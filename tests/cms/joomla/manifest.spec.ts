import { describe, expect, it } from 'vitest';
import {
	parseJoomlaManifest,
	parseUpdateFeed,
	parseXml,
	pickUpdate
} from '../../../src/cms/joomla';
import { COMPONENT } from './fixtures';

describe('parseXml', () => {
	it('decodes predefined and numeric references and drops comments', () => {
		const { root } = parseXml('<a x="1 &amp; 2"><!-- note --><b>&lt;&#65;&#x42;</b></a>');
		expect(root.attrs.x).toBe('1 & 2');
		expect(root.children[0]!.text).toBe('<AB');
	});

	it('never expands an external entity', () => {
		const xml = '<!DOCTYPE a [<!ENTITY e SYSTEM "file:///etc/passwd">]><a>&e;</a>';
		const { root, doctype } = parseXml(xml);
		expect(doctype).toBe(true);
		expect(root.text).toBe('&e;');
	});

	it('refuses a document that is not well formed', () => {
		expect(() => parseXml('<a><b></a>')).toThrow(/not well-formed/);
	});
});

describe('parseJoomlaManifest', () => {
	it('reads a component and its install roots', () => {
		expect(parseJoomlaManifest(COMPONENT)).toMatchObject({
			root: 'extension',
			type: 'component',
			name: 'com_bsprobe',
			element: 'com_bsprobe',
			version: '1.0.0',
			scriptfile: 'script.php',
			roots: ['components/com_bsprobe'],
			notes: []
		});
	});

	it('adds the administrator root only when the manifest declares administration files', () => {
		const xml = COMPONENT.replace(
			'</extension>',
			'<administration><files folder="admin"/></administration></extension>'
		);
		expect(parseJoomlaManifest(xml).roots).toEqual([
			'components/com_bsprobe',
			'administrator/components/com_bsprobe'
		]);
	});

	it('places plugins by group and modules by client', () => {
		const plugin = parseJoomlaManifest(
			'<extension type="plugin" group="system" method="upgrade"><name>PLG</name><element>bsx</element><version>1</version></extension>'
		);
		expect(plugin.roots).toEqual(['plugins/system/bsx']);
		const module = parseJoomlaManifest(
			'<extension type="module" client="administrator"><name>Mod</name><element>mod_x</element></extension>'
		);
		expect(module.roots).toEqual(['administrator/modules/mod_x']);
	});

	it('takes a plugin element from its files when there is no element element', () => {
		const plugin = parseJoomlaManifest(
			'<extension type="plugin" group="system" version="3.9"><name>System - Helix Ultimate Framework</name><files><filename plugin="helixultimate">helixultimate.php</filename></files></extension>'
		);
		expect(plugin.element).toBe('helixultimate');
		expect(plugin.roots).toEqual(['plugins/system/helixultimate']);
	});

	it('takes a wrapper roots from the extensions it declares, not its own temporary element', () => {
		const wrapper = parseJoomlaManifest(
			'<extension type="plugin" group="system" method="upgrade"><name>Wrapper</name><files><filename plugin="tmp_w">installer.script.php</filename></files><plugins><plugin plugin="helixultimate" group="system"/></plugins><template name="shaper_w"/></extension>'
		);
		expect(wrapper.roots).toEqual(['templates/shaper_w', 'plugins/system/helixultimate']);
	});

	it('reads a legacy 1.5 manifest and notes it instead of refusing it', () => {
		const m = parseJoomlaManifest(
			'<install type="module" version="1.5.0" client="site"><name>mod_old</name><files><filename module="mod_old">mod_old.php</filename></files></install>'
		);
		expect(m.root).toBe('install');
		expect(m.type).toBe('module');
		expect(m.roots).toEqual(['modules/mod_old']);
		expect(m.notes).toEqual(['legacy root <install>', 'legacy schema version 1.5.0']);
	});

	it('gives a package no roots of its own', () => {
		expect(
			parseJoomlaManifest('<extension type="package"><name>pkg</name></extension>').roots
		).toEqual([]);
	});

	it('refuses a document whose root is not an extension manifest', () => {
		expect(() => parseJoomlaManifest('<updates/>')).toThrow(/not an extension manifest/);
	});
});

describe('update feeds', () => {
	const FEED = `<updates>
	<update><name>X</name><version>1.4.0</version>
		<downloads><downloadurl type="full" format="zip">https://example.test/x-1.4.zip</downloadurl></downloads>
		<targetplatform name="joomla" version="5.*"/></update>
	<update><name>X</name><version>2.0.0</version>
		<downloads><downloadurl type="full" format="zip">https://example.test/x-2.0.zip</downloadurl></downloads>
		<targetplatform name="joomla" version="6.*"/></update>
	<update><name>X</name><version>1.5.0</version>
		<downloads><downloadurl type="full" format="zip">https://example.test/x-1.5.zip</downloadurl></downloads>
		<targetplatform name="joomla" version="5.*"/></update>
	<update><name>X</name><version>9.0.0</version><targetplatform name="joomla" version="5.*"/></update>
</updates>`;

	it('picks the newest release for the Joomla major', () => {
		const entries = parseUpdateFeed(FEED);
		expect(pickUpdate(entries, 5)?.url).toBe('https://example.test/x-1.5.zip');
		expect(pickUpdate(entries, 6)?.version).toBe('2.0.0');
		expect(pickUpdate(entries, 4)).toBeUndefined();
	});
});
