#!/usr/bin/env bash
set -euo pipefail

if [[ ! -d typedoc ]]; then
	echo "no TypeDoc output at typedoc; run 'bun run docs:build' first" >&2
	exit 1
fi

if [[ ! -f docs/index.html ]]; then
	echo "docs/index.html is generated from README.md; run 'bun run docs:site' first." >&2
	exit 1
fi

commit_as=(-c "user.email=action@github.com" -c "user.name=GitHub Action")

start="$(git symbolic-ref --quiet --short HEAD || git rev-parse HEAD)"
tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"; git switch -f -q "$start" 2> /dev/null || true' EXIT

# staged before the branch switch, because these only exist on the source branch
mkdir -p "$tmpdir/docs"
cp -R typedoc/. "$tmpdir/docs/"
cp docs/index.html docs/CNAME docs/buildsmith.webp "$tmpdir/"

if git fetch origin gh-pages 2> /dev/null; then
	git branch --no-track -f gh-pages origin/gh-pages 2> /dev/null || true
	git switch -f gh-pages
elif git show-ref --verify --quiet refs/heads/gh-pages; then
	git switch -f gh-pages
else
	git switch --orphan gh-pages
	git rm -rq --cached . 2> /dev/null || true
fi

rm -rf docs
cp -R "$tmpdir/docs" docs
cp "$tmpdir/index.html" "$tmpdir/CNAME" "$tmpdir/buildsmith.webp" .

git add -A -- docs index.html CNAME buildsmith.webp

if git diff --cached --quiet; then
	echo "No documentation changes to deploy."
	exit 0
fi

git "${commit_as[@]}" commit -m "Update documentation ($1)"
git push origin gh-pages
