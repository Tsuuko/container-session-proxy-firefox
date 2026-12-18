import {
  DEFAULT_COOKIE_STORE_ID,
  DEFAULT_SETTINGS,
  STORAGE_KEY,
  buildProxyFromSettings,
  createSessionContext,
  loadSettings,
  normalizeSettings,
  saveSettings,
  type ParsedProxy,
  type ProxyCredentials,
  type ProxyInfoShape,
  type ProxySettings,
} from '@/utils/proxy-config';

type RuntimeRequest =
  | { type: 'get-status' }
  | { type: 'open-ip-check' }
  | { type: 'randomize-hash' }
  | { settings: ProxySettings; type: 'save-settings' };

interface StatusResponse {
  configError?: string;
  cookieStoreId: string;
  enabled: boolean;
  proxyType?: ProxyInfoShape['type'];
  sessionId: string;
  settings: ProxySettings;
}

interface RandomizeHashResponse {
  hashSalt: string;
}

interface WebRequestDetails {
  cookieStoreId?: string;
  requestId: string;
  tabId?: number;
  url?: string;
}

interface AuthRequestDetails extends WebRequestDetails {
  challenger?: {
    host?: string;
    port?: number;
  };
  isProxy?: boolean;
}

interface BlockingAuthResponse {
  authCredentials?: ProxyCredentials;
  cancel?: boolean;
}

interface StoredProxyAuth {
  createdAt: number;
  credentials: ProxyCredentials;
  host: string;
  port: number;
}

interface FirefoxAuthRequiredEvent {
  addListener(
    listener: (
      details: AuthRequestDetails,
    ) => BlockingAuthResponse | Promise<BlockingAuthResponse>,
    filter: { urls: string[] },
    extraInfoSpec: ['blocking'],
  ): void;
}

interface FirefoxProxyApi {
  onError: {
    addListener(listener: (error: { message: string }) => void): void;
  };
  onRequest: {
    addListener(
      listener: (
        details: WebRequestDetails,
      ) => Promise<ProxyInfoShape | Array<ProxyInfoShape | null>>,
      filter: { urls: string[] },
    ): void;
  };
}

const DIRECT_PROXY_RESULT: Array<ProxyInfoShape | null> = [
  { type: 'direct' },
  null,
];
const PASSTHROUGH_PROXY_RESULT: ProxyInfoShape = { type: 'direct' };
const BLOCKED_PROXY: ProxyInfoShape = {
  failoverTimeout: 1,
  host: '127.0.0.1',
  port: 9,
  type: 'http',
};
const ALL_URLS_FILTER = { urls: ['<all_urls>'] };
const IP_CHECK_SITE_URL = 'https://ipleak.net/';
const AUTH_CACHE_TTL_MS = 2 * 60 * 1000;
const MAX_AUTH_CACHE_SIZE = 500;

let activeSettings: ProxySettings = DEFAULT_SETTINGS;
let settingsReady: Promise<void> | undefined;
let settingsMutationQueue: Promise<void> = Promise.resolve();
const authCredentialsByRequestId = new Map<string, StoredProxyAuth>();
const attemptedProxyAuthRequestIds = new Set<string>();

export default defineBackground(() => {
  settingsReady = refreshSettings();
  const proxyApi = browser.proxy as unknown as FirefoxProxyApi;

  browser.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local' || !changes[STORAGE_KEY]) {
      return;
    }

    activeSettings = normalizeSettings(changes[STORAGE_KEY].newValue);
    void applyPrivacySettings(activeSettings);
  });

  proxyApi.onRequest.addListener(handleProxyRequest, ALL_URLS_FILTER);
  proxyApi.onError.addListener((error) => {
    console.warn('Container Session Proxy error:', error.message);
  });

  const authRequiredEvent = browser.webRequest
    .onAuthRequired as unknown as FirefoxAuthRequiredEvent;
  authRequiredEvent.addListener(handleProxyAuthRequired, ALL_URLS_FILTER, [
    'blocking',
  ]);
  browser.webRequest.onBeforeRedirect.addListener(
    cleanAuthState,
    ALL_URLS_FILTER,
  );
  browser.webRequest.onCompleted.addListener(cleanAuthState, ALL_URLS_FILTER);
  browser.webRequest.onErrorOccurred.addListener(
    cleanAuthState,
    ALL_URLS_FILTER,
  );

  browser.runtime.onMessage.addListener((message: RuntimeRequest) => {
    if (!message || typeof message !== 'object') {
      return undefined;
    }

    if (message.type === 'get-status') {
      return getStatus();
    }

    if (message.type === 'save-settings') {
      return updateSettings(message.settings);
    }

    if (message.type === 'open-ip-check') {
      return openIpCheckSite();
    }

    if (message.type === 'randomize-hash') {
      return randomizeHashSalt();
    }

    return undefined;
  });
});

async function refreshSettings(): Promise<void> {
  try {
    activeSettings = await loadSettings();
  } catch (error) {
    console.warn('Failed to load settings:', getErrorMessage(error));
    activeSettings = DEFAULT_SETTINGS;
  }

  await applyPrivacySettings(activeSettings);
}

async function handleProxyRequest(
  details: WebRequestDetails,
): Promise<ProxyInfoShape | Array<ProxyInfoShape | null>> {
  await settingsReady;
  cleanAuthState(details);

  if (!activeSettings.enabled) {
    return PASSTHROUGH_PROXY_RESULT;
  }

  const cookieStoreId = await resolveRequestCookieStoreId(details);

  if (shouldUseDirectConnection(cookieStoreId, details.url)) {
    return DIRECT_PROXY_RESULT;
  }

  try {
    const parsedProxy = buildProxy({ cookieStoreId });

    rememberAuthCredentials(details.requestId, parsedProxy);

    return [parsedProxy.info, null];
  } catch (error) {
    console.warn('Proxy configuration is invalid:', getErrorMessage(error));
    return [BLOCKED_PROXY, null];
  }
}

function shouldUseDirectConnection(
  cookieStoreId: string | undefined,
  url: string | undefined,
): boolean {
  return (
    !activeSettings.enabled ||
    (activeSettings.directNonContainer &&
      !isContainerCookieStoreId(cookieStoreId)) ||
    (activeSettings.bypassLocal && isLocalUrl(url))
  );
}

async function handleProxyAuthRequired(
  details: AuthRequestDetails,
): Promise<BlockingAuthResponse> {
  if (!details.isProxy) {
    return {};
  }

  await settingsReady;

  const storedAuth = getStoredAuthCredentials(details.requestId);
  const credentials =
    storedAuth &&
    matchesProxyChallenger(details.challenger, storedAuth.host, storedAuth.port)
      ? storedAuth.credentials
      : await getFallbackCredentials(details);

  if (!credentials) {
    return {};
  }

  if (attemptedProxyAuthRequestIds.has(details.requestId)) {
    return { cancel: true };
  }

  rememberAttemptedProxyAuth(details.requestId);

  return {
    authCredentials: {
      password: credentials.password,
      username: credentials.username,
    },
  };
}

function cleanAuthState(details: WebRequestDetails): void {
  authCredentialsByRequestId.delete(details.requestId);
  attemptedProxyAuthRequestIds.delete(details.requestId);
}

function rememberAuthCredentials(
  requestId: string,
  parsedProxy: ParsedProxy,
): void {
  if (parsedProxy.info.type !== 'http' && parsedProxy.info.type !== 'https') {
    return;
  }

  if (
    !parsedProxy.credentials ||
    !parsedProxy.info.host ||
    typeof parsedProxy.info.port !== 'number'
  ) {
    return;
  }

  const now = Date.now();
  pruneAuthCache(now);
  authCredentialsByRequestId.delete(requestId);
  authCredentialsByRequestId.set(requestId, {
    createdAt: now,
    credentials: parsedProxy.credentials,
    host: parsedProxy.info.host,
    port: parsedProxy.info.port,
  });
}

function getStoredAuthCredentials(
  requestId: string,
): StoredProxyAuth | undefined {
  const storedAuth = authCredentialsByRequestId.get(requestId);

  if (!storedAuth) {
    return undefined;
  }

  if (Date.now() - storedAuth.createdAt > AUTH_CACHE_TTL_MS) {
    authCredentialsByRequestId.delete(requestId);
    return undefined;
  }

  return storedAuth;
}

function rememberAttemptedProxyAuth(requestId: string): void {
  attemptedProxyAuthRequestIds.delete(requestId);
  attemptedProxyAuthRequestIds.add(requestId);

  while (attemptedProxyAuthRequestIds.size > MAX_AUTH_CACHE_SIZE) {
    const oldest = attemptedProxyAuthRequestIds.values().next().value;

    if (oldest === undefined) {
      break;
    }

    attemptedProxyAuthRequestIds.delete(oldest);
  }
}

function pruneAuthCache(now: number): void {
  for (const [requestId, entry] of authCredentialsByRequestId) {
    if (now - entry.createdAt > AUTH_CACHE_TTL_MS) {
      authCredentialsByRequestId.delete(requestId);
      attemptedProxyAuthRequestIds.delete(requestId);
    } else {
      break;
    }
  }

  while (authCredentialsByRequestId.size >= MAX_AUTH_CACHE_SIZE) {
    const oldest = authCredentialsByRequestId.keys().next().value;

    if (oldest === undefined) {
      break;
    }

    authCredentialsByRequestId.delete(oldest);
    attemptedProxyAuthRequestIds.delete(oldest);
  }
}

async function getFallbackCredentials(
  details: AuthRequestDetails,
): Promise<ProxyCredentials | undefined> {
  if (!activeSettings.enabled) {
    return undefined;
  }

  const cookieStoreId = await resolveRequestCookieStoreId(details);

  if (shouldUseDirectConnection(cookieStoreId, details.url)) {
    return undefined;
  }

  try {
    const parsedProxy = buildProxy({ cookieStoreId });

    if (parsedProxy.info.type === 'socks' || !parsedProxy.credentials) {
      return undefined;
    }

    if (
      !matchesProxyChallenger(
        details.challenger,
        parsedProxy.info.host,
        parsedProxy.info.port,
      )
    ) {
      return undefined;
    }

    return parsedProxy.credentials;
  } catch {
    return undefined;
  }
}

function matchesProxyChallenger(
  challenger: AuthRequestDetails['challenger'],
  host: string | undefined,
  port: number | undefined,
): boolean {
  if (!challenger?.host || typeof challenger.port !== 'number') {
    return false;
  }

  if (!host || typeof port !== 'number') {
    return false;
  }

  return (
    normalizeHostname(challenger.host) === normalizeHostname(host) &&
    challenger.port === port
  );
}

function buildProxy(
  details: Pick<WebRequestDetails, 'cookieStoreId'>,
): ParsedProxy {
  return buildProxyFromSettings(
    activeSettings,
    details.cookieStoreId || DEFAULT_COOKIE_STORE_ID,
  );
}

async function resolveRequestCookieStoreId(
  details: WebRequestDetails,
): Promise<string | undefined> {
  if (details.cookieStoreId) {
    return details.cookieStoreId;
  }

  if (typeof details.tabId !== 'number' || details.tabId < 0) {
    return undefined;
  }

  try {
    const tab = await browser.tabs.get(details.tabId);

    return getTabCookieStoreId(tab);
  } catch {
    return undefined;
  }
}

async function getStatus(): Promise<StatusResponse> {
  await settingsReady;

  const tab = await getActiveTab();
  return createStatusResponse(getTabCookieStoreId(tab));
}

async function updateSettings(
  settings: ProxySettings,
): Promise<StatusResponse> {
  return enqueueSettingsMutation(async () => {
    await settingsReady;

    const nextSettings = normalizeSettings(settings);

    if (nextSettings.enabled) {
      const validationError = validateProxySettings(nextSettings);

      if (validationError) {
        const status = await getStatus();
        status.configError = validationError;

        return status;
      }
    }

    activeSettings = nextSettings;
    await saveSettings(activeSettings);
    await applyPrivacySettings(activeSettings);

    return getStatus();
  });
}

function validateProxySettings(settings: ProxySettings): string | undefined {
  try {
    buildProxyFromSettings(settings, DEFAULT_COOKIE_STORE_ID);
    return undefined;
  } catch (error) {
    return getErrorMessage(error);
  }
}

async function randomizeHashSalt(): Promise<RandomizeHashResponse> {
  return enqueueSettingsMutation(async () => {
    await settingsReady;

    const hashSalt = createRandomSalt();
    activeSettings = normalizeSettings({
      ...activeSettings,
      hashSalt,
    });
    await saveSettings(activeSettings);

    return { hashSalt };
  });
}

function enqueueSettingsMutation<T>(task: () => Promise<T>): Promise<T> {
  const next = settingsMutationQueue.then(task);
  settingsMutationQueue = next.then(
    () => undefined,
    () => undefined,
  );

  return next;
}

async function applyPrivacySettings(settings: ProxySettings): Promise<void> {
  const privacyApi = browser.privacy as typeof browser.privacy & {
    network?: {
      peerConnectionEnabled?: {
        clear(details: Record<string, never>): Promise<void>;
        set(details: { value: boolean }): Promise<void>;
      };
    };
  };
  const peerConnectionEnabled = privacyApi.network?.peerConnectionEnabled;

  if (!peerConnectionEnabled) {
    console.warn(
      'WebRTC privacy setting is unavailable in this Firefox build.',
    );
    return;
  }

  try {
    if (settings.disableWebRtc) {
      await peerConnectionEnabled.set({ value: false });
      return;
    }

    await peerConnectionEnabled.clear({});
  } catch (error) {
    console.warn(
      'Failed to apply WebRTC privacy setting:',
      getErrorMessage(error),
    );
  }
}

async function openIpCheckSite(): Promise<void> {
  const tab = await getActiveTab();
  const createProperties: Record<string, unknown> = {
    active: true,
    cookieStoreId: getTabCookieStoreId(tab),
    url: IP_CHECK_SITE_URL,
  };

  if (typeof tab?.id === 'number') {
    createProperties.openerTabId = tab.id;
  }

  if (typeof tab?.windowId === 'number') {
    createProperties.windowId = tab.windowId;
  }

  const createTab = browser.tabs.create as unknown as (
    properties: Record<string, unknown>,
  ) => Promise<Browser.tabs.Tab>;

  await createTab(createProperties);
}

function createStatusResponse(cookieStoreId: string): StatusResponse {
  const context = createSessionContext(cookieStoreId, activeSettings);
  const response: StatusResponse = {
    cookieStoreId,
    enabled: activeSettings.enabled,
    sessionId: context.session,
    settings: activeSettings,
  };

  if (!activeSettings.proxyUrlTemplate.trim()) {
    if (activeSettings.enabled) {
      response.configError = 'Proxy URL is empty.';
    }

    return response;
  }

  try {
    const parsedProxy = buildProxyFromSettings(activeSettings, cookieStoreId);

    response.proxyType = parsedProxy.info.type;
  } catch (error) {
    response.configError = getErrorMessage(error);
  }

  return response;
}

async function getActiveTab(): Promise<Browser.tabs.Tab | undefined> {
  const tabs = await browser.tabs.query({
    active: true,
    currentWindow: true,
  });

  return tabs[0];
}

function getTabCookieStoreId(tab: Browser.tabs.Tab | undefined): string {
  return (
    (tab as (Browser.tabs.Tab & { cookieStoreId?: string }) | undefined)
      ?.cookieStoreId || DEFAULT_COOKIE_STORE_ID
  );
}

function isContainerCookieStoreId(cookieStoreId: string | undefined): boolean {
  return Boolean(cookieStoreId?.startsWith('firefox-container-'));
}

function isLocalUrl(urlValue: string | undefined): boolean {
  if (!urlValue) {
    return false;
  }

  try {
    const url = new URL(urlValue);
    const hostname = normalizeHostname(url.hostname);

    return (
      isLocalHostname(hostname) ||
      isPrivateIpv4(hostname) ||
      isPrivateIpv6(hostname)
    );
  } catch {
    return false;
  }
}

function normalizeHostname(hostname: string): string {
  return hostname.replace(/^\[|\]$/gu, '').toLowerCase();
}

function isLocalHostname(hostname: string): boolean {
  const normalized = hostname.replace(/\.+$/u, '');

  return (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local')
  );
}

function isPrivateIpv4(hostname: string): boolean {
  const octets = parseIpv4Octets(hostname);

  return octets ? isPrivateIpv4Octets(octets) : false;
}

function parseIpv4Octets(hostname: string): number[] | undefined {
  const parts = hostname.split('.');

  if (parts.length !== 4) {
    return undefined;
  }

  const octets = parts.map((part) => Number(part));

  if (
    octets.some(
      (octet, index) =>
        !Number.isInteger(octet) ||
        octet < 0 ||
        octet > 255 ||
        String(octet) !== parts[index],
    )
  ) {
    return undefined;
  }

  return octets;
}

function isPrivateIpv4Octets(octets: number[]): boolean {
  const [a, b] = octets;

  if (a === undefined || b === undefined) {
    return false;
  }

  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

function isPrivateIpv6(hostname: string): boolean {
  const hextets = parseIpv6Hextets(hostname);

  if (!hextets) {
    return false;
  }

  const isAllZeroPrefix = hextets.slice(0, 7).every((value) => value === 0);

  if (isAllZeroPrefix && (hextets[7] === 0 || hextets[7] === 1)) {
    return true;
  }

  if (
    hextets.slice(0, 5).every((value) => value === 0) &&
    hextets[5] === 0xffff
  ) {
    const octets = [
      (hextets[6] >> 8) & 0xff,
      hextets[6] & 0xff,
      (hextets[7] >> 8) & 0xff,
      hextets[7] & 0xff,
    ];

    return isPrivateIpv4Octets(octets);
  }

  const firstValue = hextets[0];

  return (firstValue & 0xfe00) === 0xfc00 || (firstValue & 0xffc0) === 0xfe80;
}

function parseIpv6Hextets(hostname: string): number[] | undefined {
  if (!hostname.includes(':')) {
    return undefined;
  }

  const halves = hostname.split('::');

  if (halves.length > 2) {
    return undefined;
  }

  const left = parseIpv6Side(halves[0], halves.length === 1);

  if (!left) {
    return undefined;
  }

  if (halves.length === 1) {
    return left.length === 8 ? left : undefined;
  }

  const right = parseIpv6Side(halves[1], true);

  if (!right) {
    return undefined;
  }

  const missingCount = 8 - (left.length + right.length);

  if (missingCount < 1) {
    return undefined;
  }

  return [...left, ...Array<number>(missingCount).fill(0), ...right];
}

function parseIpv6Side(
  side: string,
  allowIpv4Tail: boolean,
): number[] | undefined {
  if (!side) {
    return [];
  }

  const parts = side.split(':');
  const values: number[] = [];

  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];

    if (allowIpv4Tail && index === parts.length - 1 && part.includes('.')) {
      const octets = parseIpv4Octets(part);

      if (!octets) {
        return undefined;
      }

      values.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      continue;
    }

    if (!/^[0-9a-f]{1,4}$/u.test(part)) {
      return undefined;
    }

    values.push(Number.parseInt(part, 16));
  }

  return values;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function createRandomSalt(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);

  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );
}
