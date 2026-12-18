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

## Development

```bash
npm ci && (cd server && npm ci)
npx expo start            # app (Expo Go / dev build)
node server/index.js      # API (needs server/.env, see server/.env.example)
npm run check             # typecheck + lint
```

