# Suwan's FundManager

Offline-first personal finance, debt & loan manager with cloud sync, built with React Native + Expo.

<p>
  <a href="https://fundmanager-api-aphxbabxdvd2g5a0.uaenorth-01.azurewebsites.net/download/apk"><img src="https://img.shields.io/badge/Download-APK-10b981?style=flat-square&logo=android" alt="Download APK"/></a>
  <a href="https://fundmanager-api-aphxbabxdvd2g5a0.uaenorth-01.azurewebsites.net"><img src="https://img.shields.io/badge/Visit-Live_Site-0078d4?style=flat-square&logo=microsoftazure" alt="Live Site"/></a>
  <a href="https://github.com/suwandhital/fundmanager/releases/latest"><img src="https://img.shields.io/github/v/release/suwandhital/fundmanager?style=flat-square&logo=github&label=Release" alt="Release"/></a>
</p>

## About

Suwan's FundManager helps you track income & expenses, manage loans & debts (to-pay / to-receive), view financial analytics, and export PDF statements to email. It works 100% offline with local storage and automatically syncs to MongoDB Atlas via Azure when online.

**Key features**
- Transactions: add, edit, delete, search, filter, date range
- Loans & Debts: to-pay / to-receive, interest accrual, payment tracking, settlement
- Analytics: health score, savings rate, category ranking, monthly trends
- PDF Export: email formatted statements
- Biometric login, dark/light theme, OTA updates

**Stack:** React Native 0.88 · Expo SDK 58 · TypeScript · AsyncStorage · MongoDB Atlas · Express 5 · Azure App Service

## How releases work (fully automatic)

Every push to `main` runs [`.github/workflows/release.yml`](.github/workflows/release.yml):

1. **Check**: typecheck, lint, and compute the app's native *fingerprint* (runtime version).
2. **Android APK** (only when native code/config changed): build, sign with the release key, publish a GitHub Release. Installed apps show a "New version available" banner linking to it.
3. **Deploy**: export the JS bundle, **sign** the over-the-air (OTA) manifest, deploy API + website to Azure, then smoke-test.

Installed apps check for OTA updates at launch and on resume, download in the background, and apply them right after launch or the next time you return to the app, so a half-filled form is never lost. The app only accepts updates signed with the key matching `certs/certificate.pem`.

**Required GitHub secrets:** `AZUREAPPSERVICE_PUBLISHPROFILE_…` (existing), `EXPO_UPDATES_PRIVATE_KEY`, `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`. Keep `keys/` (git-ignored) backed up somewhere safe: losing the keystore means users must reinstall to update.

## Live sync

The app holds a WebSocket to `/api/live` while it is open. The server only sends "something changed" hints; data always travels through the normal authenticated sync, with polling as a fallback. Connections are tracked in memory, so run a single App Service instance, or add a shared message bus before scaling out.

## Security

- **API:** limits per network, account and user; per-account throttling of password guessing; bounded request sizes, storage and email; sessions revocable by logout or password change. See `server/security.js`.
- **Website:** a single download page with no JavaScript; the Content-Security-Policy blocks all scripts. Styles belong in `server/public/site.css`.
- **App:** credentials only in the Android Keystore / iOS Keychain, lock screen when biometrics are enabled, slowed offline password guessing, signed updates, allow-listed links.
- **Email:** addresses are verified with one-time codes before statements can be sent; passwords can be reset the same way. Both need the `SMTP_*` settings.
- **Tests:** `server/test/attacks.test.js` attacks the real server on every release; a failure blocks the deploy.

```bash
docker run --rm -p 127.0.0.1:27017:27017 mongo:7
cd server && TEST_MONGO_URI=mongodb://127.0.0.1:27017 npm test
```

## Development

```bash
npm ci && (cd server && npm ci)
npx expo start            # app (Expo Go / dev build)
node server/index.js      # API (needs server/.env, see server/.env.example)
npm run check             # typecheck + lint
```

