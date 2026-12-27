#!/usr/bin/env node
// Desktop email authentication, end to end, with nothing simulated between the
// two products: the real Rust Desktop authentication service (`po-client`
// `cloud::auth::Broker`, real `Http` adapter, PKCE, loopback listener, browser
// handoff receiver) compiled behind `--features test-support`, and the real
// Cloud `/login` and `/home` pages in Chromium.
//
// Scenarios covered:
//   2.1 Desktop email sign-in through Web `/login` -> authenticated -> sign-out
//   2.2 Desktop email sign-up (`?mode=signup`) -> authenticated -> sign-out (hermetic)
//   2.3 Session isolation: Desktop sign-out preserves Web session; Web sign-out
//       preserves Desktop session (verified via live Supabase token refresh) (hermetic)
//
// Hermetic mode (PR checks): SUPABASE_URL + SUPABASE_ANON_KEY describe a local
// Supabase; a tiny loopback HTTP server answers Desktop's `/api/v1/auth/config`
// and `/api/v1/auth/initialize` calls over real HTTP.
// Deployed mode (post-deploy checks): API_BASE points at a real Cloud API and
// Desktop reads its Supabase configuration from there, as the app does.

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import readline from "node:readline";
import { chromium } from "playwright";

const env = process.env;
const required = (name) => {
  const value = env[name]?.trim();
  if (!value) fail(`Missing required environment variable ${name}.`);
  return value;
};

const desktopRoot = env.DESKTOP_ROOT?.trim() ? path.resolve(env.DESKTOP_ROOT) : null;
const webOrigin = new URL(required("WEB_ORIGIN")).origin;
const email = required("E2E_EMAIL");
const password = required("E2E_PASSWORD");
const deployed = Boolean(env.API_BASE?.trim());
const resultsDir = path.resolve(env.RESULTS_DIR || "results");
const timeoutMs = Number(env.E2E_TIMEOUT_MS || 90_000);
mkdirSync(resultsDir, { recursive: true });

const log = [];
const record = (kind, message, detail) => {
  const entry = {
    at: new Date().toISOString(),
    kind,
    message: redact(String(message)),
    ...(detail ? { detail: redact(JSON.stringify(detail)) } : {}),
  };
  log.push(entry);
  console.log(`[${entry.kind}] ${entry.message}${entry.detail ? ` ${entry.detail}` : ""}`);
};

const authBin = resolveDesktopAuthBinary();
const stubApi = deployed
  ? null
  : await startHermeticCloudApi({
      supabaseUrl: required("SUPABASE_URL"),
      anonKey: required("SUPABASE_ANON_KEY"),
    });
const cloudApiBase = deployed ? required("API_BASE") : stubApi.apiBase;

const desktop = await startDesktopHarness({
  bin: authBin,
  apiBase: cloudApiBase,
  webOrigin,
});

const browser = await chromium.launch({ headless: env.HEADED !== "1" });
let activePage = null;

let exitCode = 0;
try {
  // ── 2.1: Desktop email sign-in -> authenticated -> sign-out ────────────────
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    activePage = page;
    attachBrowserLogging(page);

    try {
      const loginUrl = await step("Desktop starts sign-in", async () => {
        const response = await desktop.command({ cmd: "sign_in", timeout_ms: timeoutMs });
        if (response.event !== "browser_url" || !response.url) {
          throw new Error(`Desktop did not emit a login URL: ${JSON.stringify(response)}`);
        }
        const url = new URL(response.url);
        if (url.origin !== webOrigin || url.pathname !== "/login") {
          throw new Error(`Desktop opened an unexpected URL origin/path: ${url.origin}${url.pathname}`);
        }
        if (url.searchParams.get("client") !== "desktop") {
          throw new Error("Desktop login URL is missing client=desktop.");
        }
        if (url.searchParams.get("mode")) {
          throw new Error(`Desktop sign-in URL should not include mode=${url.searchParams.get("mode")}.`);
        }
        if (response.state?.status !== "signing-in") {
          throw new Error(`Desktop status is ${response.state?.status}, expected signing-in.`);
        }
        return response.url;
      });

      await completeDesktopEmailSignIn(page, loginUrl, email, password, "sign-in");

      await step("Desktop is signed in as this person", async () => {
        const state = await waitDesktopAuthenticated(email);
        if (stubApi && stubApi.initCalls.length === 0) {
          throw new Error("Desktop did not call /api/v1/auth/initialize after sign-in.");
        }
        record("desktop", "authenticated", { email: state.email, user_id: state.user_id });
      });

      await step("Desktop signs out", async () => {
        await desktopSignOut();
      });
    } finally {
      await context.close().catch(() => {});
    }
  }

  // ── 2.2 & 2.3: Hermetic-only flows (create fresh user + isolation checks) ──
  if (!deployed) {
    // ── 2.2: Desktop email sign-up -> authenticated -> sign-out ──────────────
    const signupEmail = `desktop-signup-${Date.now()}-${randomBytes(4).toString("hex")}@example.test`;
    const signupPassword = `Pw-${randomBytes(12).toString("hex")}!9`;

    {
      const context = await browser.newContext();
      const page = await context.newPage();
      activePage = page;
      attachBrowserLogging(page);

      try {
        const signupUrl = await step("Desktop starts sign-up", async () => {
          const response = await desktop.command({ cmd: "sign_up", timeout_ms: timeoutMs });
          if (response.event !== "browser_url" || !response.url) {
            throw new Error(`Desktop did not emit a sign-up URL: ${JSON.stringify(response)}`);
          }
          const url = new URL(response.url);
          if (url.origin !== webOrigin || url.pathname !== "/login") {
            throw new Error(`Desktop opened an unexpected sign-up URL: ${url.origin}${url.pathname}`);
          }
          if (url.searchParams.get("client") !== "desktop" || url.searchParams.get("mode") !== "signup") {
            throw new Error("Desktop sign-up URL must include client=desktop and mode=signup.");
          }
          if (response.state?.status !== "signing-in") {
            throw new Error(`Desktop status is ${response.state?.status}, expected signing-in.`);
          }
          return response.url;
        });

        const callback = new URL(new URL(signupUrl).searchParams.get("desktop_callback"));
        let handoff = null;
        page.on("response", (response) => {
          const url = new URL(response.url());
          if (url.origin === callback.origin && url.pathname === "/auth/session") handoff = response;
        });

        await step("Browser opens Desktop sign-up directly on Create your account", async () => {
          const response = await page.goto(signupUrl, { waitUntil: "domcontentloaded", timeout: timeoutMs });
          if (!response?.ok()) throw new Error(`Sign-up page returned HTTP ${response?.status()}.`);
          await page.getByRole("heading", { name: "Create your account" }).waitFor({ state: "visible", timeout: timeoutMs });
        });

        await step("Person signs up with name, email and password", async () => {
          const nameField = page.getByPlaceholder("Your name");
          await nameField.waitFor({ state: "visible", timeout: timeoutMs });
          await nameField.fill("Desktop Tester");
          const emailField = page.locator('input[type="email"]');
          await emailField.fill(signupEmail);
          await page.getByRole("button", { name: "Continue", exact: true }).click();

          const passwordField = page.getByPlaceholder("Create a password");
          await passwordField.waitFor({ state: "visible", timeout: timeoutMs });
          await passwordField.fill(signupPassword);
          await page.getByRole("button", { name: "Continue", exact: true }).click();
        });

        await step("Browser hands new account session to Desktop", async () => {
          await page.waitForURL(
            (url) => url.origin === callback.origin && url.pathname === "/auth/session",
            { timeout: timeoutMs }
          );
          await page.waitForLoadState("domcontentloaded");
          if (!handoff) throw new Error("The browser reached the Desktop listener without a recorded response.");
          if (handoff.status() !== 200) {
            throw new Error(`Desktop listener answered HTTP ${handoff.status()}: ${(await page.innerText("body")).slice(0, 300)}`);
          }
        });

        await step("Desktop is signed in as the newly registered person", async () => {
          await waitDesktopAuthenticated(signupEmail);
        });

        await step("Desktop signs out after sign-up", async () => {
          await desktopSignOut();
        });
      } finally {
        await context.close().catch(() => {});
      }
    }

    // ── 2.3: Session isolation between Desktop and Web ───────────────────────
    {
      const context = await browser.newContext();
      const webPage = await context.newPage();
      activePage = webPage;
      attachBrowserLogging(webPage);

      try {
        await step("Web signs in with email and password", async () => {
          const response = await webPage.goto(`${webOrigin}/login`, { waitUntil: "domcontentloaded", timeout: timeoutMs });
          if (!response?.ok()) throw new Error(`Web /login returned HTTP ${response?.status()}.`);
          const emailField = webPage.locator('input[type="email"]');
          await emailField.waitFor({ state: "visible", timeout: timeoutMs });
          await emailField.fill(email);
          await emailField.press("Enter");
          const passwordField = webPage.locator('input[type="password"]');
          await passwordField.waitFor({ state: "visible", timeout: timeoutMs });
          await passwordField.fill(password);
          await passwordField.press("Enter");
          await webPage.waitForURL((url) => url.origin === webOrigin && !url.pathname.startsWith("/login"), {
            timeout: timeoutMs,
          });
          await dismissWelcomeModalIfPresent(webPage);
        });

        await step("Desktop signs in within the same browser without disturbing Web", async () => {
          const start = await desktop.command({ cmd: "sign_in", timeout_ms: timeoutMs });
          if (start.event !== "browser_url" || !start.url) {
            throw new Error(`Desktop did not emit a login URL: ${JSON.stringify(start)}`);
          }
          const desktopTab = await context.newPage();
          activePage = desktopTab;
          attachBrowserLogging(desktopTab);
          try {
            await completeDesktopEmailSignIn(desktopTab, start.url, email, password, "isolation sign-in #1");
            await waitDesktopAuthenticated(email);
          } finally {
            await desktopTab.close().catch(() => {});
            activePage = webPage;
          }
        });

        await step("Desktop signs out while Web remains signed in", async () => {
          await desktopSignOut();
          await webPage.reload({ waitUntil: "domcontentloaded", timeout: timeoutMs });
          await webPage.waitForLoadState("networkidle").catch(() => {});
          const currentUrl = new URL(webPage.url());
          if (currentUrl.pathname.startsWith("/login")) {
            throw new Error(`Web session was unexpectedly invalidated after Desktop sign-out (redirected to ${currentUrl.pathname}).`);
          }
          await dismissWelcomeModalIfPresent(webPage);
          const accountBtn = webAccountTrigger(webPage);
          await accountBtn.waitFor({ state: "visible", timeout: timeoutMs });
          await accountBtn.click();
          await webPage.getByText(email, { exact: false }).first().waitFor({ state: "visible", timeout: timeoutMs });
          await webPage.keyboard.press("Escape");
        });

        await step("Desktop signs in again while Web is still signed in", async () => {
          const start = await desktop.command({ cmd: "sign_in", timeout_ms: timeoutMs });
          if (start.event !== "browser_url" || !start.url) {
            throw new Error(`Desktop did not emit a login URL: ${JSON.stringify(start)}`);
          }
          const desktopTab = await context.newPage();
          activePage = desktopTab;
          attachBrowserLogging(desktopTab);
          try {
            await completeDesktopEmailSignIn(desktopTab, start.url, email, password, "isolation sign-in #2");
            await waitDesktopAuthenticated(email);
          } finally {
            await desktopTab.close().catch(() => {});
            activePage = webPage;
          }
        });

        await step("Web signs out cleanly via UI", async () => {
          await dismissWelcomeModalIfPresent(webPage);
          const accountBtn = webAccountTrigger(webPage);
          await accountBtn.waitFor({ state: "visible", timeout: timeoutMs });
          await accountBtn.click();
          const signOutBtn = webPage
            .getByRole("menuitem", { name: "Sign out", exact: true })
            .or(webPage.getByRole("button", { name: "Sign out", exact: true }));
          await signOutBtn.waitFor({ state: "visible", timeout: timeoutMs });
          await signOutBtn.click();
          await webPage.waitForURL((url) => url.origin === webOrigin && url.pathname === "/login", {
            timeout: timeoutMs,
          });
          // Confirm server middleware rejects protected route after Web sign-out.
          await webPage.goto(`${webOrigin}/home`, { waitUntil: "domcontentloaded", timeout: timeoutMs });
          await webPage.waitForURL((url) => url.origin === webOrigin && url.pathname === "/login", {
            timeout: timeoutMs,
          });
        });

        await step("Desktop session remains valid and refreshes against Supabase after Web sign-out", async () => {
          const restored = await desktop.command({ cmd: "restore", timeout_ms: timeoutMs });
          const state = restored.state;
          if (restored.timed_out || state?.status !== "authenticated") {
            throw new Error(
              `Desktop session did not survive Web sign-out: status=${state?.status}, error=${state?.error}`
            );
          }
          if (state.email?.toLowerCase() !== email.toLowerCase()) {
            throw new Error("Desktop restored as a different account after Web sign-out.");
          }
          if (!state.has_refresh_credential || !state.credential_valid) {
            throw new Error("Desktop lost its valid refresh credential after Web sign-out.");
          }
          if (state.error) {
            throw new Error(`Desktop reported an error on restore: ${state.error}`);
          }
        });

        await step("Desktop final sign-out", async () => {
          await desktopSignOut();
        });
      } finally {
        await context.close().catch(() => {});
      }
    }
  }
} catch (error) {
  exitCode = 1;
  record("failure", error instanceof Error ? error.message : String(error));
  if (activePage) {
    await activePage.screenshot({ path: path.join(resultsDir, "failure.png"), fullPage: true }).catch(() => {});
    const text = await activePage.innerText("body").catch(() => "");
    writeFileSync(
      path.join(resultsDir, "failure-page.txt"),
      `${redact(activePage.url())}\n\n${redact(text).slice(0, 4000)}\n`
    );
  }
} finally {
  await desktop.close().catch(() => {});
  if (stubApi) await stubApi.close().catch(() => {});
  await browser.close().catch(() => {});
  const summary = {
    result: exitCode === 0 ? "passed" : "failed",
    mode: deployed ? "deployed" : "hermetic",
    webOrigin,
    apiBase: deployed ? cloudApiBase : null,
    log,
  };
  writeFileSync(path.join(resultsDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  console.log(`Desktop email sign-in: ${summary.result.toUpperCase()}`);
}
process.exit(exitCode);

async function completeDesktopEmailSignIn(page, loginUrl, userEmail, userPassword, label) {
  const callback = new URL(new URL(loginUrl).searchParams.get("desktop_callback"));
  let handoff = null;
  const onResponse = (response) => {
    const url = new URL(response.url());
    if (url.origin === callback.origin && url.pathname === "/auth/session") handoff = response;
  };
  page.on("response", onResponse);

  try {
    await step(`Browser opens the Desktop login page (${label})`, async () => {
      const response = await page.goto(loginUrl, { waitUntil: "domcontentloaded", timeout: timeoutMs });
      if (!response?.ok()) throw new Error(`Login page returned HTTP ${response?.status()}.`);
    });

    await step(`Person enters email and password (${label})`, async () => {
      const emailField = page.locator('input[type="email"]');
      await emailField.waitFor({ state: "visible", timeout: timeoutMs });
      await emailField.fill(userEmail);
      await emailField.press("Enter");
      const passwordField = page.locator('input[type="password"]');
      await passwordField.waitFor({ state: "visible", timeout: timeoutMs });
      await passwordField.fill(userPassword);
      await passwordField.press("Enter");
    });

    await step(`Browser hands the session to Desktop (${label})`, async () => {
      await page.waitForURL(
        (url) => url.origin === callback.origin && url.pathname === "/auth/session",
        { timeout: timeoutMs }
      );
      await page.waitForLoadState("domcontentloaded");
      if (!handoff) throw new Error("The browser reached the Desktop listener without a recorded response.");
      if (handoff.status() !== 200) {
        throw new Error(`Desktop listener answered HTTP ${handoff.status()}: ${(await page.innerText("body")).slice(0, 300)}`);
      }
    });
  } finally {
    page.off("response", onResponse);
  }
}

async function waitDesktopAuthenticated(expectedEmail) {
  const response = await desktop.command({ cmd: "wait_authenticated", timeout_ms: timeoutMs });
  const state = response.state;
  if (response.timed_out || state?.status !== "authenticated") {
    throw new Error(
      `Desktop status is ${state?.status}, expected authenticated (error=${state?.error ?? "none"}).`
    );
  }
  if (state.email?.toLowerCase() !== expectedEmail.toLowerCase()) {
    throw new Error(`Desktop is signed in as ${state.email}, expected ${expectedEmail}.`);
  }
  if (!state.has_refresh_credential || !state.credential_valid) {
    throw new Error("Desktop did not persist a valid refresh credential.");
  }
  if (state.error) {
    throw new Error(`Desktop reported sign-in error: ${state.error}`);
  }
  return state;
}

async function desktopSignOut() {
  const response = await desktop.command({ cmd: "sign_out", timeout_ms: timeoutMs });
  const state = response.state;
  if (response.timed_out || state?.status !== "signed-out") {
    throw new Error(`Desktop did not sign out (status=${state?.status}, error=${state?.error}).`);
  }
  if (state.has_refresh_credential) {
    throw new Error("Desktop still holds a saved refresh credential after sign-out.");
  }
  if (state.error) {
    throw new Error(`Desktop reported sign-out error: ${state.error}`);
  }
}

function webAccountTrigger(page) {
  return page
    .locator(".ade-account-footer-btn")
    .or(page.getByRole("button", { name: "Account", exact: true }));
}

async function dismissWelcomeModalIfPresent(page) {
  const skip = page.getByRole("button", { name: "Skip", exact: true });
  try {
    await skip.waitFor({ state: "visible", timeout: 2_500 });
    await skip.click();
  } catch {
    // Modal already dismissed or absent.
  }
}

function attachBrowserLogging(page) {
  page.on("console", (message) => {
    if (["error", "warning"].includes(message.type())) record("browser-console", message.text());
  });
  page.on("pageerror", (error) => record("browser-pageerror", error.message));
}

function resolveDesktopAuthBinary() {
  if (env.DESKTOP_AUTH_BIN?.trim()) {
    const explicit = path.resolve(env.DESKTOP_AUTH_BIN.trim());
    if (!existsSync(explicit)) fail(`DESKTOP_AUTH_BIN does not exist: ${explicit}`);
    return explicit;
  }
  if (!desktopRoot) {
    fail("Set DESKTOP_AUTH_BIN or DESKTOP_ROOT so the Rust Desktop auth harness can be located.");
  }
  const binaryName = process.platform === "win32" ? "cloud-auth-e2e.exe" : "cloud-auth-e2e";
  const built = path.join(desktopRoot, "target", "debug", binaryName);
  if (env.DESKTOP_SKIP_BUILD === "1" && existsSync(built)) {
    return built;
  }
  const cargo = env.CARGO?.trim() || (existsSync(path.join(env.HOME || "", ".cargo/bin/cargo")) ? path.join(env.HOME || "", ".cargo/bin/cargo") : "cargo");
  record("desktop", "Building Rust cloud-auth-e2e harness");
  const build = spawnSync(
    cargo,
    ["build", "--locked", "-p", existsSync(path.join(desktopRoot, "client/Cargo.toml")) ? "po-client" : "po-workspace", "--features", "test-support", "--bin", "cloud-auth-e2e"],
    { cwd: desktopRoot, stdio: "inherit" }
  );
  if (build.status !== 0) {
    fail(`Failed to build Rust Desktop cloud-auth-e2e harness (exit ${build.status}).`);
  }
  if (!existsSync(built)) {
    fail(`Expected Rust Desktop auth harness at ${built} after build.`);
  }
  return built;
}

async function startDesktopHarness({ bin, apiBase, webOrigin: web }) {
  const child = spawn(bin, [], {
    env: {
      ...process.env,
      CLOUD_API_BASE: apiBase,
      CLOUD_WEB_ORIGIN: web,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const rl = readline.createInterface({ input: child.stdout });
  const pending = [];
  const buffered = [];
  let exited = null;

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      record("desktop-stdout", trimmed);
      return;
    }
    if (pending.length > 0) {
      const next = pending.shift();
      next.resolve(parsed);
    } else {
      buffered.push(parsed);
    }
  });

  child.stderr.on("data", (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) {
      if (line.trim()) record("desktop-stderr", line.trim());
    }
  });

  child.on("exit", (code, signal) => {
    exited = { code, signal };
    while (pending.length > 0) {
      pending.shift().reject(new Error(`Desktop harness exited unexpectedly (code=${code}, signal=${signal}).`));
    }
  });

  const nextMessage = (ms = timeoutMs) =>
    new Promise((resolve, reject) => {
      if (buffered.length > 0) {
        resolve(buffered.shift());
        return;
      }
      if (exited) {
        reject(new Error(`Desktop harness already exited (code=${exited.code}, signal=${exited.signal}).`));
        return;
      }
      const timer = setTimeout(() => {
        const index = pending.indexOf(entry);
        if (index >= 0) pending.splice(index, 1);
        reject(new Error(`Timed out waiting for Desktop harness response after ${ms}ms.`));
      }, ms);
      const entry = {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      pending.push(entry);
    });

  const ready = await nextMessage(30_000);
  if (ready.event !== "ready") {
    throw new Error(`Desktop harness sent unexpected startup event: ${JSON.stringify(ready)}`);
  }

  return {
    async command(payload) {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
      return nextMessage(payload.timeout_ms ? payload.timeout_ms + 15_000 : timeoutMs + 15_000);
    },
    async close() {
      if (!exited) {
        try {
          child.stdin.write(`${JSON.stringify({ cmd: "quit" })}\n`);
          child.stdin.end();
        } catch {
          // ignore
        }
        await Promise.race([
          new Promise((resolve) => child.once("exit", resolve)),
          new Promise((resolve) => setTimeout(resolve, 2_000)),
        ]);
        if (!exited) child.kill("SIGTERM");
      }
      rl.close();
    },
  };
}

async function startHermeticCloudApi({ supabaseUrl, anonKey }) {
  const initCalls = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/api/v1/auth/config") {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(
        JSON.stringify({
          code: 0,
          message: "ok",
          data: { supabase_url: supabaseUrl, supabase_anon_key: anonKey },
        })
      );
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/v1/auth/initialize") {
      const authHeader = req.headers.authorization || "";
      if (!authHeader.startsWith("Bearer ") || authHeader.length < 20) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: 401, message: "Missing bearer token", data: null }));
        return;
      }
      initCalls.push({ at: new Date().toISOString() });
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ code: 0, message: "ok", data: { initialized: true } }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ code: 404, message: `Not served in hermetic check: ${url.pathname}`, data: null }));
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  const apiBase = `http://127.0.0.1:${addr.port}/api/v1`;
  return {
    apiBase,
    initCalls,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function step(name, action) {
  record("step", name);
  const result = await action();
  record("step", `${name}: ok`);
  return result;
}

function redact(value) {
  return value
    .replace(/[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/g, "[jwt]")
    .replace(
      /((?:refresh|access)_token|code_verifier|code_challenge|desktop_state|state|code|password)=[^&\s"]+/gi,
      "$1=[redacted]"
    );
}

function fail(message) {
  console.error(message);
  process.exit(2);
}
