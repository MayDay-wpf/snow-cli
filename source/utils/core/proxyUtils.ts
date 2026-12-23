import {getProxyConfig, sanitizeProxyHost} from '../config/proxyConfig.js';
import {Agent, ProxyAgent, setGlobalDispatcher} from 'undici';
import {getDefaultUserAgent} from './version.js';

let globalProxyInitialized = false;
let directAgent: Agent | undefined;

function isPrivateIPv4(host: string): boolean {
	const octets = host.split('.');
	if (octets.length !== 4 || octets.some(octet => !/^\d+$/.test(octet))) {
		return false;
	}

	const values = octets.map(Number);
	if (values.some(value => value < 0 || value > 255)) {
		return false;
	}

	const first = values[0] ?? -1;
	const second = values[1] ?? -1;
	return (
		first === 0 ||
		first === 10 ||
		first === 127 ||
		(first === 100 && second >= 64 && second <= 127) ||
		(first === 169 && second === 254) ||
		(first === 172 && second >= 16 && second <= 31) ||
		(first === 192 && second === 168)
	);
}

/**
 * 判断主机是否为本机或私有网络地址。
 * 代理只用于外部请求，避免全局 ProxyAgent 把 MCP 的本地请求也转发到代理。
 */
export function isLocalOrPrivateHost(host: string): boolean {
	const normalized =
		host
			.trim()
			.toLowerCase()
			.replace(/^\[|\]$/g, '')
			.split('%', 1)[0] ?? '';

	if (
		normalized === 'localhost' ||
		normalized.endsWith('.localhost') ||
		normalized.endsWith('.local')
	) {
		return true;
	}

	if (isPrivateIPv4(normalized)) {
		return true;
	}

	if (normalized === '::' || normalized === '::1') {
		return true;
	}

	if (normalized.startsWith('::ffff:')) {
		return isPrivateIPv4(normalized.slice('::ffff:'.length));
	}

	const firstColon = normalized.indexOf(':');
	if (firstColon === -1) {
		return false;
	}

	const firstHextet = normalized.slice(0, firstColon);
	const firstByte = Number.parseInt(firstHextet.slice(0, 2), 16);
	const secondByte = Number.parseInt(
		firstHextet.length > 2
			? firstHextet.slice(2, 4)
			: normalized.slice(firstColon + 1, firstColon + 3),
		16,
	);

	return (
		(firstByte >= 0xfc && firstByte <= 0xfd) ||
		(firstByte === 0xfe && secondByte >= 0x80 && secondByte <= 0xbf)
	);
}

/** 默认端口映射：NO_PROXY 条目未指定端口时按协议默认端口比较。 */
const DEFAULT_PROTOCOL_PORTS: Record<string, number> = {
	'http:': 80,
	'https:': 443,
	'ws:': 80,
	'wss:': 443,
};

interface NoProxyRule {
	hostname: string;
	port: number;
	allowAll: boolean;
	subdomainsOnly: boolean;
}

/** 规范化主机名：小写、去掉 IPv6 方括号与末尾的点。 */
function normalizeProxyHostname(hostname: string): string {
	return hostname
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, '')
		.replace(/\.$/, '');
}

/**
 * 解析单条 NO_PROXY 规则。
 * 支持 `*`、`domain`、`.domain`、`*.domain`、`host:port`、`[ipv6]:port`
 * 以及带协议前缀的条目（协议与路径会被忽略）。
 */
function parseNoProxyRule(rawEntry: string): NoProxyRule | undefined {
	let entry = rawEntry.trim().toLowerCase();
	if (!entry) {
		return undefined;
	}

	if (entry === '*') {
		return {hostname: '', port: 0, allowAll: true, subdomainsOnly: false};
	}

	// 容忍 `http://host:port` 这类条目，去掉协议与路径部分。
	entry = entry.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
	const pathIndex = entry.indexOf('/');
	if (pathIndex !== -1) {
		entry = entry.slice(0, pathIndex);
	}

	let hostname = entry;
	let port = 0;

	if (entry.startsWith('[')) {
		const closingIndex = entry.indexOf(']');
		if (closingIndex === -1) {
			return undefined;
		}

		hostname = entry.slice(1, closingIndex);
		const portPart = entry.slice(closingIndex + 1);
		if (portPart.startsWith(':') && /^\d+$/.test(portPart.slice(1))) {
			port = Number.parseInt(portPart.slice(1), 10);
		}
	} else {
		const colonIndex = entry.indexOf(':');
		if (colonIndex !== -1 && colonIndex === entry.lastIndexOf(':')) {
			const portPart = entry.slice(colonIndex + 1);
			if (/^\d+$/.test(portPart)) {
				hostname = entry.slice(0, colonIndex);
				port = Number.parseInt(portPart, 10);
			}
		}
	}

	let subdomainsOnly = false;
	if (hostname.startsWith('*.')) {
		subdomainsOnly = true;
		hostname = hostname.slice(2);
	} else {
		hostname = hostname.replace(/^\.+/, '');
	}

	if (!hostname) {
		return undefined;
	}

	return {hostname, port, allowAll: false, subdomainsOnly};
}

/** 判断主机与端口是否命中单条 NO_PROXY 规则。 */
function matchesNoProxyRule(
	hostname: string,
	port: number,
	rule: NoProxyRule,
): boolean {
	if (rule.allowAll) {
		return true;
	}

	if (rule.port !== 0 && rule.port !== port) {
		return false;
	}

	if (hostname === rule.hostname) {
		return !rule.subdomainsOnly;
	}

	return hostname.endsWith(`.${rule.hostname}`);
}

/** 解析 NO_PROXY / no_proxy 环境变量，判断目标 URL 是否命中白名单。 */
function matchesNoProxy(targetUrl: URL): boolean {
	const noProxy = process.env['no_proxy'] || process.env['NO_PROXY'];
	if (!noProxy) {
		return false;
	}

	const hostname = normalizeProxyHostname(targetUrl.hostname);
	const parsedPort = Number.parseInt(targetUrl.port, 10);
	const port = Number.isNaN(parsedPort)
		? DEFAULT_PROTOCOL_PORTS[targetUrl.protocol] ?? 0
		: parsedPort;

	for (const token of noProxy.split(/[,\s]+/)) {
		const rule = parseNoProxyRule(token);
		if (rule && matchesNoProxyRule(hostname, port, rule)) {
			return true;
		}
	}

	return false;
}

/**
 * 判断 URL 是否应绕过应用代理。
 * 本机/私有地址始终直连；外部地址命中 NO_PROXY / no_proxy 白名单时直连。
 * 无法解析的 URL 默认仍使用代理。
 */
export function shouldBypassProxy(targetUrl: string): boolean {
	try {
		const url = new URL(targetUrl);
		return isLocalOrPrivateHost(url.hostname) || matchesNoProxy(url);
	} catch {
		return false;
	}
}

function getDirectAgent(): Agent {
	if (!directAgent) {
		directAgent = new Agent();
	}

	return directAgent;
}

/**
 * 初始化全局代理（让所有fetch请求自动走代理）
 * 优先使用Snow配置，其次使用系统环境变量
 */
export function initGlobalProxy(): void {
	if (globalProxyInitialized) {
		return;
	}

	let proxyUrl: string | undefined;

	//优先使用Snow代理配置
	const proxyConfig = getProxyConfig();
	if (proxyConfig.enabled) {
		const host = sanitizeProxyHost(proxyConfig.host);
		proxyUrl = `http://${host}:${proxyConfig.port}`;
	} else {
		//其次使用系统环境变量
		proxyUrl =
			process.env['https_proxy'] ||
			process.env['HTTPS_PROXY'] ||
			process.env['http_proxy'] ||
			process.env['HTTP_PROXY'];
	}

	if (proxyUrl) {
		try {
			const agent = new ProxyAgent(proxyUrl);
			setGlobalDispatcher(agent);
			globalProxyInitialized = true;
		} catch (error) {
			console.error('Failed to initialize global proxy:', error);
		}
	}
}

/**
 * 创建 undici ProxyAgent（如果启用了代理）
 * @param targetUrl - 目标 URL（用于日志或未来扩展）
 * @returns ProxyAgent，如果未启用代理则返回 undefined
 */
export function createProxyAgent(
	targetUrl: string,
): ProxyAgent | Agent | undefined {
	// 全局 ProxyAgent 会接管没有 dispatcher 的 fetch。为本地和私有网络
	// 请求显式指定直连 Agent，才能真正绕过全局代理。
	if (shouldBypassProxy(targetUrl)) {
		return getDirectAgent();
	}

	const proxyConfig = getProxyConfig();

	// 如果代理未启用，直接返回 undefined
	if (!proxyConfig.enabled) {
		return undefined;
	}

	// 构建代理 URL
	const host = sanitizeProxyHost(proxyConfig.host);
	const proxyUrl = `http://${host}:${proxyConfig.port}`;

	try {
		return new ProxyAgent(proxyUrl);
	} catch (error) {
		// 代理创建失败，返回 undefined 让请求直连
		console.error('Failed to create proxy agent:', error);
		return undefined;
	}
}

/** 检查 headers 中是否已有 User-Agent（大小写不敏感），用于保证自定义请求头优先。 */
function hasUserAgentHeader(headers: RequestInit['headers']): boolean {
	if (!headers) {
		return false;
	}

	if (headers instanceof Headers) {
		return headers.has('User-Agent');
	}

	if (Array.isArray(headers)) {
		return headers.some(([name]) => name.toLowerCase() === 'user-agent');
	}

	return Object.keys(headers).some(name => name.toLowerCase() === 'user-agent');
}

/** 在未显式提供 User-Agent 时注入 Snow CLI 默认 UA；自定义 UA 原样保留。 */
function withDefaultUserAgent(
	headers: RequestInit['headers'],
): RequestInit['headers'] {
	if (hasUserAgentHeader(headers)) {
		return headers;
	}

	const userAgent = getDefaultUserAgent();
	if (!headers) {
		return {'User-Agent': userAgent};
	}

	if (headers instanceof Headers) {
		const next = new Headers(headers);
		next.set('User-Agent', userAgent);
		return next;
	}

	if (Array.isArray(headers)) {
		return [...headers, ['User-Agent', userAgent]];
	}

	return {...headers, 'User-Agent': userAgent};
}

/**
 * 为 fetch 请求添加代理支持
 * 使用 undici 的 dispatcher 选项（Node.js 原生 fetch 支持）
 * 未显式提供 User-Agent 时注入 Snow CLI 默认 UA，自定义请求头优先。
 * @param url - 请求 URL
 * @param options - fetch 选项
 * @returns 添加了代理支持与默认 UA 的 fetch 选项
 */
export function addProxyToFetchOptions(
	url: string,
	options: RequestInit = {},
): RequestInit {
	const optionsWithUserAgent: RequestInit = {
		...options,
		headers: withDefaultUserAgent(options.headers),
	};

	const agent = createProxyAgent(url);

	if (!agent) {
		return optionsWithUserAgent;
	}

	// 使用 undici 的 dispatcher 选项
	// Node.js 原生 fetch 基于 undici，支持 dispatcher
	return {
		...optionsWithUserAgent,
		// @ts-expect-error - Node.js fetch 支持 dispatcher 选项，但 TypeScript 类型定义中没有
		dispatcher: agent,
	};
}
