import {
  DEFAULT_COOKIE_STORE_ID,
  DEFAULT_SETTINGS,
  createSessionContext,
  normalizeSettings,
  type ProxySettings,
} from '@/utils/proxy-config';
import './style.css';

declare const __APP_VERSION__: string;

type RuntimeRequest =
  | { type: 'get-status' }
  | { type: 'open-ip-check' }
  | { type: 'randomize-hash' }
  | { settings: ProxySettings; type: 'save-settings' };

interface StatusResponse {
  configError?: string;
  cookieStoreId: string;
  enabled: boolean;
  proxyType?: string;
  sessionId: string;
  settings: ProxySettings;
}

interface RandomizeHashResponse {
  hashSalt: string;
}

const appVersion = __APP_VERSION__;

const elements = {
  appVersion: query<HTMLElement>('#appVersion'),
  bypassLocal: query<HTMLInputElement>('#bypassLocal'),
  cookieStoreId: query<HTMLElement>('#cookieStoreId'),
  disableWebRtc: query<HTMLInputElement>('#disableWebRtc'),
  directNonContainer: query<HTMLInputElement>('#directNonContainer'),
  enabled: query<HTMLInputElement>('#enabled'),
  message: query<HTMLElement>('#message'),
  openIpCheck: query<HTMLButtonElement>('#openIpCheck'),
  proxyUrlTemplate: query<HTMLTextAreaElement>('#proxyUrlTemplate'),
  randomizeHash: query<HTMLButtonElement>('#randomizeHash'),
  save: query<HTMLButtonElement>('#save'),
  sessionId: query<HTMLElement>('#sessionId'),
  sessionPreview: query<HTMLElement>('#sessionPreview'),
  sessionTemplate: query<HTMLInputElement>('#sessionTemplate'),
  settingsForm: query<HTMLFormElement>('#settingsForm'),
  templateContainerId: query<HTMLElement>('#templateContainerId'),
  templateContainerSlug: query<HTMLElement>('#templateContainerSlug'),
  templateCookieStoreId: query<HTMLElement>('#templateCookieStoreId'),
  templateHash: query<HTMLElement>('#templateHash'),
  templateHashLong: query<HTMLElement>('#templateHashLong'),
};

elements.appVersion.textContent = appVersion;

let currentCookieStoreId = DEFAULT_COOKIE_STORE_ID;
let currentHashSalt = DEFAULT_SETTINGS.hashSalt;
let savedSettings = DEFAULT_SETTINGS;
let isInitialized = false;
let settingsActionQueue: Promise<void> = Promise.resolve();
let pendingActionCount = 0;

void initialize();

elements.settingsForm.addEventListener('submit', (event) => {
  event.preventDefault();
  queueSettingsAction(saveCurrentSettings);
});

elements.sessionTemplate.addEventListener('input', () => {
  renderTemplateValues(currentCookieStoreId, collectSettings());
});

[
  elements.bypassLocal,
  elements.disableWebRtc,
  elements.directNonContainer,
  elements.enabled,
].forEach((element) => {
  element.addEventListener('change', () => {
    if (!isInitialized) {
      return;
    }

    const includeInputs = element === elements.enabled && element.checked;
    setMessage('Applying...', 'muted');
    queueSettingsAction(() => saveControlSettings(includeInputs));
  });
});

elements.openIpCheck.addEventListener('click', () => {
  void openIpCheckSite();
});

elements.randomizeHash.addEventListener('click', () => {
  queueSettingsAction(randomizeHash);
});

async function initialize(): Promise<void> {
  setMessage('Loading...', 'muted');
  setControlsDisabled(true);

  try {
    const status = await sendMessage<StatusResponse>({ type: 'get-status' });
    renderStatus(status);
    setMessage(
      status.configError || '',
      status.configError ? 'error' : 'muted',
    );
    isInitialized = true;
    setControlsDisabled(false);
  } catch (error) {
    setMessage(getErrorMessage(error), 'error');
  }
}

function queueSettingsAction(action: () => Promise<void>): void {
  if (!isInitialized) {
    return;
  }

  pendingActionCount += 1;
  settingsActionQueue = settingsActionQueue
    .catch(() => undefined)
    .then(async () => {
      try {
        await action();
      } finally {
        pendingActionCount -= 1;
      }
    });
}

async function saveCurrentSettings(): Promise<void> {
  setBusy(true);
  setMessage('Saving...', 'muted');

  try {
    const status = await sendMessage<StatusResponse>({
      settings: collectSettings(),
      type: 'save-settings',
    });

    renderStatus(status, {
      syncToggles: pendingActionCount === 1 || Boolean(status.configError),
      updateInputs: !status.configError,
    });

    if (status.configError) {
      setMessage(status.configError, 'error');
      return;
    }

    setMessage('Saved.', 'success');
  } catch (error) {
    setMessage(getErrorMessage(error), 'error');
  } finally {
    setBusy(false);
  }
}

async function saveControlSettings(includeInputs: boolean): Promise<void> {
  try {
    const status = await sendMessage<StatusResponse>({
      settings: includeInputs ? collectSettings() : collectControlSettings(),
      type: 'save-settings',
    });

    renderStatus(status, {
      syncToggles: pendingActionCount === 1 || Boolean(status.configError),
      updateInputs: includeInputs && !status.configError,
    });

    if (status.configError) {
      setMessage(status.configError, 'error');
      return;
    }

    setMessage('Applied.', 'success');
  } catch (error) {
    setMessage(getErrorMessage(error), 'error');
  }
}

async function randomizeHash(): Promise<void> {
  setBusy(true);
  setMessage('Randomizing hash...', 'muted');

  try {
    const response = await sendMessage<RandomizeHashResponse>({
      type: 'randomize-hash',
    });

    currentHashSalt = response.hashSalt;
    savedSettings = normalizeSettings({
      ...savedSettings,
      hashSalt: response.hashSalt,
    });
    elements.sessionId.textContent = createSessionContext(
      currentCookieStoreId,
      savedSettings,
    ).session;
    renderTemplateValues(currentCookieStoreId, collectSettings());
    setMessage('Hash randomized.', 'success');
  } catch (error) {
    setMessage(getErrorMessage(error), 'error');
  } finally {
    setBusy(false);
  }
}

async function openIpCheckSite(): Promise<void> {
  elements.openIpCheck.disabled = true;

  try {
    await sendMessage<void>({ type: 'open-ip-check' });
  } catch (error) {
    setMessage(getErrorMessage(error), 'error');
  } finally {
    elements.openIpCheck.disabled = false;
  }
}

function renderStatus(
  status: StatusResponse,
  options: { syncToggles?: boolean; updateInputs?: boolean } = {},
): void {
  const settings = normalizeSettings(status.settings || DEFAULT_SETTINGS);
  const syncToggles = options.syncToggles ?? true;
  const updateInputs = options.updateInputs ?? true;
  savedSettings = settings;
  currentCookieStoreId = status.cookieStoreId;
  currentHashSalt = settings.hashSalt;

  if (syncToggles) {
    elements.enabled.checked = settings.enabled;
    elements.bypassLocal.checked = settings.bypassLocal;
    elements.directNonContainer.checked = settings.directNonContainer;
    elements.disableWebRtc.checked = settings.disableWebRtc;
  }

  if (updateInputs) {
    elements.proxyUrlTemplate.value = settings.proxyUrlTemplate;
    elements.sessionTemplate.value = settings.sessionTemplate;
  }

  elements.cookieStoreId.textContent = status.cookieStoreId;
  elements.sessionId.textContent = status.sessionId;
  renderTemplateValues(status.cookieStoreId, collectSettings());
  document.body.dataset.enabled = status.enabled ? 'true' : 'false';
}

function renderTemplateValues(
  cookieStoreId: string,
  settings: ProxySettings,
): void {
  const context = createSessionContext(cookieStoreId, settings);

  elements.sessionPreview.textContent = context.session;
  elements.templateContainerId.textContent = context.containerId;
  elements.templateCookieStoreId.textContent = context.cookieStoreId;
  elements.templateContainerSlug.textContent = context.containerSlug;
  elements.templateHash.textContent = context.hash;
  elements.templateHashLong.textContent = context.hash_long;
}

function collectSettings(): ProxySettings {
  return normalizeSettings({
    bypassLocal: elements.bypassLocal.checked,
    disableWebRtc: elements.disableWebRtc.checked,
    directNonContainer: elements.directNonContainer.checked,
    enabled: elements.enabled.checked,
    hashSalt: currentHashSalt,
    proxyDns: true,
    proxyUrlTemplate: elements.proxyUrlTemplate.value,
    sessionTemplate: elements.sessionTemplate.value,
  });
}

function collectControlSettings(): ProxySettings {
  return normalizeSettings({
    ...savedSettings,
    bypassLocal: elements.bypassLocal.checked,
    disableWebRtc: elements.disableWebRtc.checked,
    directNonContainer: elements.directNonContainer.checked,
    enabled: elements.enabled.checked,
    hashSalt: currentHashSalt,
    proxyDns: true,
  });
}

function setBusy(isBusy: boolean): void {
  elements.save.disabled = isBusy;
  elements.randomizeHash.disabled = isBusy;
}

function setControlsDisabled(isDisabled: boolean): void {
  setBusy(isDisabled);
  elements.enabled.disabled = isDisabled;
  elements.bypassLocal.disabled = isDisabled;
  elements.directNonContainer.disabled = isDisabled;
  elements.disableWebRtc.disabled = isDisabled;
  elements.proxyUrlTemplate.disabled = isDisabled;
  elements.sessionTemplate.disabled = isDisabled;
}

function setMessage(
  message: string,
  tone: 'error' | 'muted' | 'success',
): void {
  elements.message.textContent = message;
  elements.message.dataset.tone = tone;
}

async function sendMessage<T>(message: RuntimeRequest): Promise<T> {
  return browser.runtime.sendMessage(message) as Promise<T>;
}

function query<T extends HTMLElement>(selector: string): T {
  const element = document.querySelector<T>(selector);

  if (!element) {
    throw new Error(`Missing element: ${selector}`);
  }

  return element;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
