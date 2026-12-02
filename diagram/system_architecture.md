# System Design Architecture: Render-Hosted Backend Serving Web & Mobile

This document details the system design architecture of **Abstracts**, illustrating how a single **Node.js/Express.js backend** hosted on **Render** concurrently serves two cross-platform client applications: **Abstracts Webdev** and **Abstracts Mobile**.

---

## 1. High-Level Architecture Diagram

```mermaid
flowchart TD
    %% Clients Tier
    subgraph CLIENTS ["Client Applications Tier"]
        WEB["Abstracts Webdev\n(React 18 + Vite + Tailwind CSS)\nHosted on Vercel / Browsers"]
        MOB["Abstracts Mobile\n(React Native 0.88 + Expo SDK 58)\nNative Android & iOS Apps"]
    end

    %% Network & Ingress Tier
    subgraph INGRESS ["Render Cloud Infrastructure & Ingress Tier"]
        RENDER_EDGE["Render Edge & Load Balancer\n(Cloudflare Anycast CDN, TLS 1.3 Termination)\nhttps://abstracts-researchhub.onrender.com"]
    end

    %% Backend Service Tier
    subgraph BACKEND ["Render Hosted Backend (Node.js & Express.js)"]
        subgraph MIDDLEWARE ["Security & Gateway Middleware Pipeline"]
            PROXY["Trust Proxy (1 Hop)\nExtracts Real Client IP"]
            HELMET["Helmet Security Headers\n(CSP, XSS, Clickjacking, Sniffing)"]
            CORS["CORS Handler\nAllowed Origins: Vercel, Localhost\nNull Origin: Native Mobile Pass-through"]
            CSRF["CSRF Protection\nOrigin/Referer Check on Mutating Requests\nBypassed for Non-Browser Mobile"]
            RATELIMIT["Rate Limiters\nGlobal: 200 req/15m\nSearch: 30 req/m | AI: 10 req/m"]
            AUTH["Dual-Mode Auth Middleware\nWeb: HttpOnly Cookie Parsing\nMobile: Authorization Bearer Header\nJWT Signature Verification"]
        end

        subgraph CONTROLLERS ["API Routing & Domain Controllers"]
            API_AUTH["/api/auth\nLogin, Register, Google Auth"]
            API_SEARCH["/api/search\nPapers Discovery & Query Proxy"]
            API_PAPERS["/api/papers\nBookmarks, Notes & Citations"]
            API_PROJECTS["/api/projects\nResearch Groups & Workspaces"]
            API_CHAT["/api/chat & /api/ai\nSummaries & Paper Reasoning"]
            API_COMMUNITY["/api/community\nPublic Discussions & Upvotes"]
            API_USER["/api/user & /api/stats\nProfiles & Analytics"]
        end
    end

    %% Data Persistence Tier
    subgraph DATA_TIER ["Persistence & Cloud Storage Tier"]
        MONGO[("MongoDB Atlas\nCloud Replica Set\n(Users, Papers, Projects, Chats)")]
        CLOUD_STORE["Cloud Storage / External CDN\n(User Avatars & Assets)"]
    end

    %% External Services Tier
    subgraph EXTERNAL_SERVICES ["External APIs & AI Inference Engines"]
        S2["Semantic Scholar API\nPrimary Academic Search & Graph"]
        OPENALEX["OpenAlex API\nFallback Scholarly Metadata"]
        GROQ["Groq Cloud API\nLlama 3 Ultra-Fast Inference"]
        GEMINI["Google Gemini API\nDeep Reasoning & Multimodal Analysis"]
        FIREBASE["Firebase Admin SDK\nGoogle OAuth Token Verification"]
    end

    %% Client to Ingress Connections
    WEB -->|"HTTPS REST Requests\nCookie: token=...\nOrigin: https://abstracts-research-hub.vercel.app"| RENDER_EDGE
    MOB -->|"HTTPS REST Requests\nAuthorization: Bearer <jwt_token>\nNo Browser Origin Header"| RENDER_EDGE

    %% Ingress to Backend
    RENDER_EDGE -->|"Reverse Proxy Forwarding\nX-Forwarded-For, X-Forwarded-Proto"| PROXY
    PROXY --> HELMET
    HELMET --> CORS
    CORS --> CSRF
    CSRF --> RATELIMIT
    RATELIMIT --> AUTH

    %% Middleware to Controllers
    AUTH --> API_AUTH
    AUTH --> API_SEARCH
    AUTH --> API_PAPERS
    AUTH --> API_PROJECTS
    AUTH --> API_CHAT
    AUTH --> API_COMMUNITY
    AUTH --> API_USER

    %% Controllers to Database & External
    API_AUTH --> MONGO
    API_AUTH --> FIREBASE
    API_PAPERS --> MONGO
    API_PROJECTS --> MONGO
    API_COMMUNITY --> MONGO
    API_USER --> MONGO
    API_USER --> CLOUD_STORE

    API_SEARCH --> S2
    API_SEARCH --> OPENALEX
    API_SEARCH --> MONGO

    API_CHAT --> GROQ
    API_CHAT --> GEMINI
    API_CHAT --> MONGO
```

---

## 2. Web vs. Mobile Interaction Matrix

Both clients interact with the exact same Render backend endpoint (`https://abstracts-researchhub.onrender.com/api`), but differ in runtime environments, storage mechanisms, and security semantics:

| Dimension | Abstracts Webdev (Web Application) | Abstracts Mobile (Native App) |
| :--- | :--- | :--- |
| **Framework & Engine** | React 18, Vite, Tailwind CSS, Radix UI | React Native 0.88, Expo SDK 58 |
| **Deployment / Distribution** | Hosted on Vercel CDN (`https://abstracts-research-hub.vercel.app`) | App Store (iOS) & Google Play Store (Android APK/AAB) |
| **Client Runtime** | Modern Web Browsers (Chrome, Safari, Firefox, Edge) | Native OS Runtime (Android ART / iOS JavaScriptCore/Hermes) |
| **Authentication Transport** | Dual Mode: Primary `HttpOnly` Cookie (`token=...`) + Optional `Authorization: Bearer <token>` | Native Header: `Authorization: Bearer <token>` |
| **Credential Storage** | Browser Cookie Jar (HttpOnly, Secure, SameSite) & `localStorage` | Secure Encrypted Storage (`@react-native-async-storage/async-storage`) |
| **CORS Validation** | Browser sends `Origin` header; verified against `ALLOWED_ORIGINS` whitelist | Native HTTP client sends no `Origin`; CORS middleware automatically permits `!origin` |
| **CSRF Defense** | Enforced on state mutations (`POST`, `PUT`, `DELETE`) via `Origin`/`Referer` inspection | Non-browser request carries no web origin, bypassing CSRF block without compromising security |
| **Google Sign-In Flow** | Firebase Web SDK popup/redirect (`signInWithPopup`) | Native Google Sign-In (`@react-native-google-signin/google-signin`) retrieving ID token |
| **Asset & File Handling** | Native HTML5 file input, Base64 / Remote URL references | Expo Image Picker (`expo-image-picker`) with remote asset uploads |

---

## 3. End-to-End Request Lifecycle & Authentication Flow

```mermaid
sequenceDiagram
    autonumber
    actor WebUser as Web Browser User
    actor MobUser as Mobile Native User
    participant WebApp as Abstracts Web (React)
    participant MobApp as Abstracts Mobile (Expo)
    participant RenderProxy as Render Edge / Proxy
    participant Backend as Express API Server
    participant DB as MongoDB Atlas
    participant ExtAPI as External APIs (S2 / Groq / Firebase)

    %% Flow 1: Web Request
    Note over WebUser, Backend: Scenario A: Web Client API Request
    WebUser->>WebApp: Performs action (e.g. Search Papers / View Projects)
    WebApp->>RenderProxy: HTTPS GET /api/search?q=machine+learning<br/>Host: abstracts-researchhub.onrender.com<br/>Origin: https://abstracts-research-hub.vercel.app<br/>Cookie: token=JWT_TOKEN
    RenderProxy->>Backend: Proxy forward with X-Forwarded-Proto: https
    Backend->>Backend: 1. CORS Check (Origin matches whitelist)<br/>2. Rate Limit Check (Search limiter: <30 req/min)<br/>3. Auth Middleware (Extracts JWT from HttpOnly cookie)
    Backend->>ExtAPI: Fetch academic graph from Semantic Scholar
    ExtAPI-->>Backend: Scholarly paper metadata JSON
    Backend->>DB: Cache query & read user bookmarks
    DB-->>Backend: Bookmarks & notes
    Backend-->>RenderProxy: 200 OK + JSON Response (CORS headers attached)
    RenderProxy-->>WebApp: 200 OK (Rendered on web screen)

    %% Flow 2: Mobile Request
    Note over MobUser, Backend: Scenario B: Mobile Client API Request
    MobUser->>MobApp: Tap "AI Chat Reasoning" on paper
    MobApp->>RenderProxy: HTTPS POST /api/chat<br/>Host: abstracts-researchhub.onrender.com<br/>Authorization: Bearer JWT_TOKEN<br/>(No Origin / Referer header)
    RenderProxy->>Backend: Proxy forward with X-Forwarded-Proto: https
    Backend->>Backend: 1. CORS Check (origin is undefined → ALLOW)<br/>2. CSRF Check (no browser origin → ALLOW)<br/>3. AI Rate Limit (<10 req/min)<br/>4. Auth Middleware (Extracts Bearer token)
    Backend->>ExtAPI: Request LLM inference via Groq / Gemini API
    ExtAPI-->>Backend: AI Generated Paper Synthesis
    Backend->>DB: Save chat message in ChatSession
    DB-->>Backend: Saved confirmation
    Backend-->>RenderProxy: 200 OK + Chat response JSON
    RenderProxy-->>MobApp: 200 OK (Updated in mobile state)
```

---

## 4. Key Architectural Patterns & Design Decisions

### 1. Unified Backend, Single Source of Truth
Instead of maintaining separate backend services for web and mobile (Backend-for-Frontend / BFF pattern), Abstracts utilizes a **single unified REST API**. Both applications consume identical JSON schemas and data contracts, drastically reducing code duplication and maintenance overhead.

### 2. Dual-Mode Authentication Gateway
- **Web App**: Authenticates via `HttpOnly` cookies (`token=...`), which the browser includes automatically with `credentials: 'include'`. This shields the web app against Cross-Site Scripting (XSS) token theft because JavaScript cannot access `document.cookie`.
- **Mobile App**: Native mobile environments do not have a standard cookie jar shared with web contexts. Instead, the mobile app sends the token via the standard HTTP header:
  ```http
  Authorization: Bearer <jwt_token>
  ```
- **Unified Middleware**: The Express `authMiddleware` seamlessly validates either format:
  ```javascript
  if (req.headers.authorization?.startsWith('Bearer ')) {
    token = req.headers.authorization.substring(7);
  } else if (req.headers.cookie) {
    token = parseCookies(req.headers.cookie).token;
  }
  ```

### 3. Intelligent CORS & CSRF Filtering
- **Browser-Specific Protections**: Cross-Site Request Forgery (CSRF) and CORS violations are browser-only vulnerabilities. The backend checks `req.headers.origin`. If present (as sent by web browsers), it validates that the origin belongs to the trusted domain list (`abstracts-research-hub.vercel.app`, `localhost:5173`).
- **Mobile Friendliness**: Native mobile network requests (via `fetch` in React Native) do not transmit an `Origin` header. The middleware recognizes requests where `!origin` and cleanly allows them to proceed to token verification, avoiding false-positive blocks.

### 4. Ephemeral Container Compatibility
Render web services run in ephemeral Linux containers where local disk storage is reset upon redeployment. The system architecture avoids local filesystem dependencies:
- User metadata, projects, chats, and references reside in **MongoDB Atlas**.
- Media assets and avatars utilize cloud URLs / external object storage.

### 5. Multi-Tier Rate Limiting for Upstream Protection
The backend acts as a protective shield for upstream third-party services:
- **Global Rate Limiter**: 200 requests / 15 minutes per IP.
- **Search Rate Limiter**: 30 requests / minute per IP to protect the Semantic Scholar API quota (1 req/sec).
- **AI Rate Limiter**: 10 requests / minute per IP to manage Groq and Google Gemini inference costs and rate limits.
