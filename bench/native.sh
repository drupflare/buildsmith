#!/usr/bin/env bash
# Runs every bench cell on paisley-park, one job at a time, under the box-wide network lock.
set -u
RIG="$HOME/buildsmith-rig"
REC="$RIG/classify/record6"
B="$RIG/bench"
OUT="$B/out"
TSV="$OUT/results.tsv"
LOCK=/tmp/paisley-net.lock
HELD=0
mkdir -p "$OUT" "$B/w" "$B/cache"
[ -s "$TSV" ] || printf 'cell\ttool\tfixture\tverdict\twall_ms\tcpu_user_ms\tcpu_sys_ms\tmax_rss_kb\trequests\tbytes\tops\tload1\tnote\n' > "$TSV"

take_lock() {
	local n=0
	until mkdir "$LOCK" 2> /dev/null; do
		n=$((n + 1))
		if [ "$n" -gt 60 ]; then
			echo "lock wait timed out" >&2
			return 1
		fi
		sleep 30
	done
	HELD=1
}

release_lock() {
	if [ "$HELD" = 1 ]; then
		rmdir "$LOCK" 2> /dev/null
		HELD=0
	fi
}
trap release_lock EXIT INT TERM HUP

# composer_row cell fixture cache-dir workdir exit-code time-file out-file
composer_row() {
	local cell=$1 fx=$2 rc=$3 timef=$4 outf=$5
	local wall user sys rss ms
	read -r wall user sys rss < "$timef"
	ms=$(awk -v s="$wall" 'BEGIN { printf "%d", s * 1000 }')
	local verdict=solved
	local note=""
	if [ "$rc" -ne 0 ]; then
		verdict=failed
		note=$(grep -m1 -E 'requirements|Problem|could not|Could not|Error' "$outf" | tr -d '\t' | cut -c1-200)
	fi
	printf '%s\tcomposer\t%s\t%s\t%s\t%s\t%s\t%s\tn/a\tn/a\tn/a\t%s\t%s\n' \
		"$cell" "$fx" "$verdict" "$ms" \
		"$(awk -v s="$user" 'BEGIN { printf "%d", s * 1000 }')" \
		"$(awk -v s="$sys" 'BEGIN { printf "%d", s * 1000 }')" \
		"$rss" "$LOAD" "$note" >> "$TSV"
}

# dry_cold / dry_warm: composer update --dry-run on the fixture's composer.json, with a fresh or reused cache.
composer_dry() {
	local cell=$1 fx=$2 cache=$3 net=$4
	local work="$B/w/$cell-$fx"
	mkdir -p "$work" "$cache/home"
	cp "$REC/$fx/composer.json" "$work/composer.json"
	if [ "$net" = 1 ]; then take_lock || return 1; fi
	LOAD=$(cut -d' ' -f1 /proc/loadavg)
	(cd "$work" && COMPOSER_HOME="$cache/home" COMPOSER_CACHE_DIR="$cache" \
		/usr/bin/time -o "$work/time.txt" -f '%e %U %S %M' \
		composer update --dry-run --no-scripts --no-plugins --no-interaction \
		> "$work/out.txt" 2>&1 < /dev/null)
	local rc=$?
	[ "$net" = 1 ] && release_lock
	composer_row "$cell" "$fx" "$rc" "$work/time.txt" "$work/out.txt"
}

# buildsmith cell: solve and install run one bun process each, the cold ones under the lock.
buildsmith() {
	local net=$1
	shift
	if [ "$net" = 1 ]; then take_lock || return 1; fi
	LOAD=$(cut -d' ' -f1 /proc/loadavg)
	(cd "$RIG/prove/buildsmith" && bun bench/cells.ts "$@" >> "$TSV" 2>> "$OUT/buildsmith.err" < /dev/null)
	local rc=$?
	[ "$net" = 1 ] && release_lock
	[ "$rc" -ne 0 ] && echo "buildsmith $* exited $rc" >&2
	return 0
}

echo "start $(date -u +%FT%TZ) load $(cut -d' ' -f1-3 /proc/loadavg) mem $(free -g | awk 'NR==2{print $7 "G avail"}')"
for fx in essex localgov_microsites fflch open_social webcms; do
	composer_dry g6-cold-native "$fx" "$B/cache/$fx" 1
	composer_dry g6-warm-native "$fx" "$B/cache/$fx" 0
	buildsmith 1 solve "$fx" cold
	buildsmith 0 solve "$fx" warm
	echo "done $fx $(date -u +%FT%TZ)"
done

# g5 native: cold locked install of webcms, no scripts or plugins, production packages only.
work="$B/w/g5-native-install-webcms"
mkdir -p "$work" "$B/cache/webcms-install"
cp "$REC/webcms/composer.json" "$REC/webcms/composer.lock" "$work/"
take_lock || exit 1
LOAD=$(cut -d' ' -f1 /proc/loadavg)
(cd "$work" && COMPOSER_HOME="$B/cache/webcms-install/home" COMPOSER_CACHE_DIR="$B/cache/webcms-install" \
	/usr/bin/time -o "$work/time.txt" -f '%e %U %S %M' \
	composer install --no-dev --no-scripts --no-plugins --no-interaction --prefer-dist \
	> "$work/out.txt" 2>&1 < /dev/null)
rc=$?
release_lock
composer_row g5-install-native webcms "$rc" "$work/time.txt" "$work/out.txt"
buildsmith 1 install webcms
echo "end $(date -u +%FT%TZ)"
