/**
 * Selects the image backend from config (WORK_BACKEND=local|fleet, default local)
 * and checks at start-up that it can run, so a missing dependency fails loudly.
 */
import { createFleetImageBackend } from './fleet.js';
import { createLocalImageBackend, loadSharp } from './local.js';

/**
 * @param {any} config  The app config (workBackend, fleetUrl, fleetToken, fleetClientId, fleetClientSecret, fleetImageClass).
 * @returns {Promise<{ name: string, inspect: Function, originalAndDisplay: Function, logo: Function }>}
 */
export async function createImageBackend(config) {
  if (config.workBackend === 'fleet') {
    return createFleetImageBackend({
      url: config.fleetUrl,
      token: config.fleetToken,
      clientId: config.fleetClientId,
      clientSecret: config.fleetClientSecret,
      imageClass: config.fleetImageClass,
    });
  }
  // Local: fail at start-up when sharp is missing, not on the first upload.
  await loadSharp();
  return createLocalImageBackend();
}
