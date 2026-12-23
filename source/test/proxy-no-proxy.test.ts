import test from 'ava';

import {shouldBypassProxy} from '../utils/core/proxyUtils.js';

const ORIGINAL_NO_PROXY = process.env['NO_PROXY'];
const ORIGINAL_LOWERCASE_NO_PROXY = process.env['no_proxy'];

function setNoProxy(value: string | undefined): void {
	delete process.env['NO_PROXY'];
	delete process.env['no_proxy'];
	if (value !== undefined) {
		process.env['NO_PROXY'] = value;
	}
}

test.after.always(() => {
	if (ORIGINAL_NO_PROXY === undefined) {
		delete process.env['NO_PROXY'];
	} else {
		process.env['NO_PROXY'] = ORIGINAL_NO_PROXY;
	}

	if (ORIGINAL_LOWERCASE_NO_PROXY === undefined) {
		delete process.env['no_proxy'];
	} else {
		process.env['no_proxy'] = ORIGINAL_LOWERCASE_NO_PROXY;
	}
});

test.serial('shouldBypassProxy matches NO_PROXY domain suffixes', t => {
	setNoProxy('cloudflareclient.com,.cloudflare.com,api.anysearch.com');

	t.true(shouldBypassProxy('https://api.anysearch.com/mcp'));
	t.true(shouldBypassProxy('https://cloudflareclient.com/x'));
	t.true(shouldBypassProxy('https://sub.cloudflare.com/x'));
	t.false(shouldBypassProxy('https://api.openai.com/v1'));
});

test.serial('shouldBypassProxy requires a domain boundary', t => {
	setNoProxy('anysearch.com');

	t.true(shouldBypassProxy('https://api.anysearch.com/mcp'));
	t.false(shouldBypassProxy('https://notanysearch.com/mcp'));
});

test.serial(
	'shouldBypassProxy supports lowercase no_proxy and wildcards',
	t => {
		delete process.env['NO_PROXY'];
		process.env['no_proxy'] = '*.internal.example.com';
		t.true(shouldBypassProxy('https://svc.internal.example.com'));
		t.false(shouldBypassProxy('https://internal.example.com'));

		process.env['no_proxy'] = '*';
		t.true(shouldBypassProxy('https://api.openai.com/v1'));
	},
);

test.serial('shouldBypassProxy respects host:port rules', t => {
	setNoProxy('api.example.com:8443');

	t.true(shouldBypassProxy('https://api.example.com:8443/x'));
	t.false(shouldBypassProxy('https://api.example.com/x'));
	t.false(shouldBypassProxy('https://api.example.com:9443/x'));
});

test.serial(
	'shouldBypassProxy supports scheme-prefixed and IPv6 NO_PROXY entries',
	t => {
		setNoProxy('https://proxy.example.com,[2001:db8::1]:8443');

		t.true(shouldBypassProxy('https://proxy.example.com/a'));
		t.true(shouldBypassProxy('https://[2001:db8::1]:8443/mcp'));
		t.false(shouldBypassProxy('https://[2001:db8::1]/mcp'));
	},
);

test.serial(
	'shouldBypassProxy keeps local bypass and proxies external hosts when NO_PROXY is unset',
	t => {
		setNoProxy(undefined);

		t.false(shouldBypassProxy('https://api.openai.com/v1'));
		t.true(shouldBypassProxy('http://localhost:3000'));
		t.true(shouldBypassProxy('http://192.168.1.10'));
	},
);
