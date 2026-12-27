import { describe, expect, it } from 'vitest';
import { coreNotes, fillScriptfiles, scriptRefs, type PackageFile } from '../../../src/cms/joomla';

const enc = new TextEncoder();
const file = (path: string, text: string): PackageFile => ({
	path,
	bytes: enc.encode(text),
	executable: false
});
const text = (f: PackageFile | undefined) => new TextDecoder().decode(f!.bytes);

const EMPTY = '<extension type="plugin"><scriptfile></scriptfile></extension>';

describe('fillScriptfiles', () => {
	it('fills an empty scriptfile when script.php sits beside its manifest', () => {
		const files = [file('plg/foo.xml', EMPTY), file('plg/script.php', '<?php')];
		const out = fillScriptfiles(files);
		expect(out.filled).toEqual(['plg/foo.xml']);
		expect(text(out.files[0])).toContain('<scriptfile>script.php</scriptfile>');
		expect(text(files[0])).toContain('<scriptfile></scriptfile>');
	});

	it('fills a self-closing scriptfile at the package root', () => {
		const out = fillScriptfiles([
			file('foo.xml', '<extension><scriptfile/></extension>'),
			file('script.php', '<?php')
		]);
		expect(text(out.files[0])).toContain('<scriptfile>script.php</scriptfile>');
	});

	it('leaves a manifest alone when no script.php sits beside it', () => {
		const out = fillScriptfiles([
			file('plg/foo.xml', EMPTY),
			file('other/script.php', '<?php')
		]);
		expect(out.filled).toEqual([]);
		expect(text(out.files[0])).toBe(EMPTY);
	});

	it('leaves a named scriptfile alone', () => {
		const named = '<extension><scriptfile>install.php</scriptfile></extension>';
		const out = fillScriptfiles([file('foo.xml', named), file('script.php', '<?php')]);
		expect(out.filled).toEqual([]);
		expect(text(out.files[0])).toBe(named);
	});
});

describe('scriptRefs', () => {
	it('names each script relative to the package root', () => {
		const refs = scriptRefs([
			file('plg/foo.xml', '<extension><scriptfile>script.php</scriptfile></extension>'),
			file('plg/script.php', '<?php')
		]);
		expect(refs).toEqual([{ manifest: 'plg/foo.xml', script: 'plg/script.php' }]);
	});

	it('leaves out a manifest whose script is not in the package', () => {
		const refs = scriptRefs([
			file('foo.xml', '<extension><scriptfile>gone.php</scriptfile></extension>')
		]);
		expect(refs).toEqual([]);
	});
});

describe('coreNotes', () => {
	it('notes an install script that names libraries/ and a manifest that loads jui/ assets', () => {
		const files = [
			file(
				'foo.xml',
				'<extension><scriptfile>script.php</scriptfile>' +
					'<css>jui/x.css</css></extension>'
			),
			file('script.php', "<?php copy($src, JPATH_ROOT . '/libraries/src/Document/x.php');")
		];
		const notes = coreNotes(files, scriptRefs(files));
		expect(notes).toHaveLength(2);
		expect(notes[0]).toContain('script.php names a path under libraries/');
		expect(notes[1]).toContain('foo.xml loads jui/ assets');
	});

	it('returns nothing for a package that names neither', () => {
		const files = [
			file('foo.xml', '<extension><scriptfile>script.php</scriptfile></extension>'),
			file('script.php', "<?php echo 'ok';")
		];
		expect(coreNotes(files, scriptRefs(files))).toEqual([]);
	});
});
