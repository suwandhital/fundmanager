import { Linking } from 'react-native';

/** The only places a link received from the server may lead: our releases and the dev mail preview. */
const TRUSTED = [
  /^https:\/\/github\.com\/suwandhital\/fundmanager\/releases\/[\w./-]+$/,
  /^https:\/\/ethereal\.email\/message\/[\w.-]+$/,
];

export const isTrustedUrl = (url: unknown): url is string =>
  typeof url === 'string' && !url.includes('..') && TRUSTED.some(re => re.test(url));

/** Opens a server-supplied link, so a tampered response can never send the user to a fake APK or phishing page. */
export async function openTrustedUrl(url: unknown): Promise<void> {
  if (isTrustedUrl(url)) await Linking.openURL(url).catch(() => {});
}
