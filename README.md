# Suwan's FundManager

<div align="center">
  <img src="assets/icon.png" width="112" height="112" alt="Suwan's FundManager Emblem" style="border-radius: 0px;" />
  <h2 style="margin-top: 14px; margin-bottom: 6px;">Suwan's FundManager</h2>
  <p><strong>Executive Offline-First Personal Finance Tracker, Debt & Loan Manager, Wealth Analytics & Cloud Sync</strong></p>

  <p>
    <a href="https://fundmanager-api-aphxbabxdvd2g5a0.uaenorth-01.azurewebsites.net/download/apk"><img src="https://img.shields.io/badge/Download-Android_APK-10b981?style=flat-square&logo=android&logoColor=white" alt="Download APK" /></a>
    <a href="https://fundmanager-api-aphxbabxdvd2g5a0.uaenorth-01.azurewebsites.net"><img src="https://img.shields.io/badge/Production-Azure_Cloud-0078d4?style=flat-square&logo=microsoftazure&logoColor=white" alt="Azure Service" /></a>
    <a href="https://github.com/suwandhital/fundmanager/releases/latest"><img src="https://img.shields.io/badge/Latest_Release-v1.2.0-6366f1?style=flat-square&logo=github&logoColor=white" alt="GitHub Release" /></a>
    <img src="https://img.shields.io/badge/Expo_SDK-58.0-black?style=flat-square&logo=expo&logoColor=white" alt="Expo SDK 58" />
    <img src="https://img.shields.io/badge/React_Native-0.88-61dafb?style=flat-square&logo=react&logoColor=black" alt="React Native 0.88" />
    <img src="https://img.shields.io/badge/Design-Neo--Brutalist_Boxy-f59e0b?style=flat-square" alt="Neo-Brutalist Boxy" />
    <img src="https://img.shields.io/badge/License-MIT-gray?style=flat-square" alt="License MIT" />
  </p>
</div>

## 🌐 Visit Live Site
**[🔗 https://fundmanager-api-aphxbabxdvd2g5a0.uaenorth-01.azurewebsites.net](https://fundmanager-api-aphxbabxdvd2g5a0.uaenorth-01.azurewebsites.net)**
---

## Overview

**Suwan's FundManager** is a high-performance personal money, debt, and wealth manager designed for mobile speed, visual clarity, data sovereignty, and peace of mind. 

Built with **React Native 0.88** and **Expo SDK 58**, it pairs an instant **100% offline-first local cache** with an automated **two-way MongoDB Atlas cloud synchronization** engine, executive **PDF statement delivery to email**, real-time **loan/interest lifecycle calculations**, and self-hosted **Over-The-Air (OTA) updates** distributed directly from **Microsoft Azure App Service**.

```
📱 Client (iOS & Android)  ◄─── HTTPS / WSS ───►  ☁️ Microsoft Azure App Service  ◄─── TLS ───►  🍃 MongoDB Atlas
  • Hermes Bytecode Engine                          • Express 5 Secure REST API                      • Encrypted Clusters
  • Biometric Keystore (0ms)                        • Self-Hosted OTA Protocol v1                    • User, Tx & Loan Collections
  • Boxy Neo-Brutalist UI                           • PDFKit Statement Generation                    • Compound Indexes
  • Local-First SQLite/AsyncStorage                 • Nodemailer SMTP Delivery                       • Dual Key Scoping
```

---

## System Architecture

```mermaid
flowchart TD
    subgraph Client["📱 Mobile Client (React Native 0.88 / Expo 58)"]
        UI["Boxy Neo-Brutalist Interface\n(Sharp Corners / Dark & Light Tokens)"]
        Storage["Hardware Keystore & AsyncStorage\n(Local Cache / Offline-First)"]
        Biometrics["Biometric Authentication\n(Hardware Sensor / Face ID / Fingerprint)"]
        SyncEngine["Auto-Sync Engine\n(Two-Way Reconciliation & Merging)"]
        LoanEngine["Loan & Interest Engine\n(Accrual & Payment Allocations)"]
        UI <--> Storage
        UI <--> Biometrics
        Storage <--> SyncEngine
        Storage <--> LoanEngine
    end

    subgraph Azure["☁️ Cloud Backend (Microsoft Azure App Service)"]
        Proxy["Security & Gateway\n(Rate Limiter / CSP / CORS / HSTS)"]
        AuthMiddleware["JWT Authentication & IDOR Guard\n(User Scoped Access)"]
        PDFEngine["PDFKit Statement Generator\n(Tabular Executive Export)"]
        EmailService["Nodemailer Delivery Engine\n(SMTP / Direct Dispatch)"]
        OTAService["Self-Hosted OTA Server\n(Protocol v1 / Hermes Bytecode)"]
        WebPortal["Production Web Portal\n(Live Health & APK Download)"]
        Proxy --> AuthMiddleware
        AuthMiddleware --> PDFEngine
        PDFEngine --> EmailService
        Proxy --> OTAService
        Proxy --> WebPortal
    end

    subgraph Database["🍃 Cloud Database (MongoDB Atlas)"]
        Users["Users Collection\n(Bcrypt / JWT / Profiles)"]
        Transactions["Transactions Collection\n(Compound Indexes / Dual Key)"]
        Loans["Loans & Payments Collection\n(Compound Indexes / Scoped)"]
    end

    SyncEngine -- "HTTPS (TLS 1.3 / Bearer Token)" --> Proxy
    AuthMiddleware --> Users
    AuthMiddleware --> Transactions
    AuthMiddleware --> Loans
```

---

## Frequently Asked Questions

<details>
<summary><strong>How do I install the APK on an Android device?</strong></summary>

1. Download `FundManager.apk` from the [Download Link](https://fundmanager-api-aphxbabxdvd2g5a0.uaenorth-01.azurewebsites.net/download/apk).
2. Tap the downloaded file in your browser or file manager.
3. If prompted with *"For your security, your phone is not allowed to install unknown apps"*, tap **Settings** and toggle **Allow from this source**.
4. Tap **Install** and launch the app.
</details>

<details>
<summary><strong>How does Over-The-Air (OTA) updates work?</strong></summary>

The app automatically checks the Azure OTA endpoint daily upon application start. When an update bundle is detected, it is silently downloaded in the background and seamlessly applied on the next cold restart without requiring manual APK reinstallation.
</details>

<details>
<summary><strong>Is my financial data isolated and secure?</strong></summary>

Yes. All transactions and loans stored locally are retained on your physical device. In the cloud backend, every database record is isolated by strict user ID and email scoping with JWT authorization and Insecure Direct Object Reference (IDOR) prevention guards.
</details>

<details>
<summary><strong>How do I export my financial records to email?</strong></summary>

In the Transactions tab, tap the **Export PDF** button. You can review your active filters (e.g. date range or search query) and enter your email address. The backend compiles a clean, executive tabular PDF statement and delivers it directly to your inbox.
</details>
