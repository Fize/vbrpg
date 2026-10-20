import { expect, test, type Browser, type Page } from "@playwright/test";

/**
 * The live channel, end to end: one browser speaks, another sees it without anybody refreshing and
 * without the page asking again. The request count is the honest part of the assertion — a page
 * that only polls would still show the line, so what is checked is that it stops reading.
 */
const adminPassword = "initial-password-1";
const origin = "http://127.0.0.1:5174";
const speakerName = "e2e-live-speaker";
const speakerPassword = "live-speaker-password-1";
const watcherName = "e2e-live-watcher";
const watcherPassword = "live-watcher-password-1";

async function login(page: Page, username: string, password: string): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("用户名").fill(username);
  await page.getByLabel("密码", { exact: true }).fill(password);
  await page.getByRole("button", { name: "登录" }).click();
  await expect(page).toHaveURL(/\/lobby$/);
}

async function csrf(page: Page): Promise<string> {
  const response = await page.request.get("/v1/auth/csrf");
  const { csrfToken } = (await response.json()) as { csrfToken: string };
  return csrfToken;
}

/** A previous run may have left the account behind; reset the password instead of refusing. */
async function provision(page: Page, username: string, password: string): Promise<void> {
  const token = await csrf(page);
  const created = await page.request.post("/v1/admin/users", {
    headers: { "x-csrf-token": token, origin },
    data: { username, temporaryPassword: password, role: "user" },
  });
  if (created.ok()) return;

  const listed = await page.request.get("/v1/admin/users");
  const { users } = (await listed.json()) as { users: Array<{ id: string; username: string }> };
  const existing = users.find((user) => user.username === username);
  expect(existing, await created.text()).toBeTruthy();
  const patched = await page.request.patch(`/v1/admin/users/${existing?.id ?? ""}`, {
    headers: { "x-csrf-token": token, origin },
    data: { resetPassword: password },
  });
  expect(patched.ok(), await patched.text()).toBeTruthy();
}

async function createRoom(page: Page): Promise<string> {
  const response = await page.request.post("/v1/rooms", {
    headers: { "x-csrf-token": await csrf(page), origin },
    data: {
      gameId: "undercover",
      seats: [
        { key: "s1", control: "human" },
        { key: "s2", control: "human" },
        { key: "s3", control: "ai" },
        { key: "s4", control: "ai" },
      ],
      variables: { civilianWord: "咖啡", undercoverWord: "茶" },
    },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  return ((await response.json()) as { roomId: string }).roomId;
}

async function asUser(browser: Browser, username: string, password: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await login(page, username, password);
  return page;
}

test.describe.serial("实时通道", () => {
  test("一条发言出现在另一个浏览器里，而那个页面没有再读一次", async ({ page, browser }) => {
    await login(page, "e2e-root", adminPassword);
    await provision(page, speakerName, speakerPassword);
    await provision(page, watcherName, watcherPassword);

    const roomId = await createRoom(page);
    // A run that fails halfway must not leave a joinable room behind: the other spec joins
    // "the" room in the lobby, and a leftover would make that ambiguous.
    try {
      await runScenario();
    } finally {
      await page.request.post(`/v1/rooms/${roomId}/close`, {
        headers: { "x-csrf-token": await csrf(page), origin },
      });
    }

    async function runScenario(): Promise<void> {
      await page.goto(`/rooms/${roomId}`);
      await page.getByRole("button", { name: "我准备好了" }).click();

      // The second human goes straight to the room and takes the empty seat there: the lobby lists
      // rooms left behind by earlier runs, and a test must not depend on which button is first.
      const watcher = await asUser(browser, watcherName, watcherPassword);
      await watcher.goto(`/rooms/${roomId}`);
      await watcher.getByRole("button", { name: "坐下（占一个空位）" }).click();
      await watcher.getByRole("button", { name: "我准备好了" }).click();

      await page.reload();
      await expect(page.getByTestId("room-blockers")).toHaveCount(0);
      await page.getByTestId("room-start").click();
      await expect(page).toHaveURL(/\/matches\/[0-9a-f-]{36}$/);
      const matchId = page.url().split("/").pop() ?? "";

      // The watcher enters the same match and stops reading: everything else arrives on the socket.
      const matchReads = new RegExp(`/v1/instances/${matchId}$`);
      let reads = 0;
      watcher.on("request", (request) => {
        if (request.method() === "GET" && matchReads.test(request.url())) reads += 1;
      });
      await watcher.goto(`/matches/${matchId}`);
      await expect(watcher.getByText("当前阶段")).toBeVisible();
      // A live socket means no "reconnecting" banner.
      await expect(watcher.getByText("实时连接断开")).toHaveCount(0);
      const readsAfterLoad = reads;
      expect(readsAfterLoad).toBeGreaterThan(0);

      await page.getByPlaceholder("你要说的话").fill("这一句走的是实时通道");
      await page.getByRole("button", { name: "提交" }).click();

      await expect(watcher.getByText("这一句走的是实时通道").first()).toBeVisible({
        timeout: 3_000,
      });

      // Polling would read again within three seconds; a pushed frame is the only reason to change.
      await watcher.waitForTimeout(4_000);
      expect(reads).toBe(readsAfterLoad);

      await watcher.context().close();
    }
  });
});
