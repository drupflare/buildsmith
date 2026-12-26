// what node's Buffer would do, for a worker without nodejs_compat

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });
const SLICE = 0x8000;

export const utf8Bytes = (text: string): Uint8Array => ENCODER.encode(text);

export const utf8Text = (bytes: Uint8Array): string => DECODER.decode(bytes);

/** one character per byte; TextDecoder's latin1 is windows-1252 and would change 0x80-0x9f */
export function latin1(bytes: Uint8Array): string {
	let out = '';
	for (let at = 0; at < bytes.length; at += SLICE) {
		out += String.fromCharCode(...bytes.subarray(at, at + SLICE));
	}
	return out;
}

export const base64 = (bytes: Uint8Array): string => btoa(latin1(bytes));
