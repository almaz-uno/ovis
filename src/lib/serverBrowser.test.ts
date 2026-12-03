import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { act, createElement } from "react";
import { openPage, type Page } from "./page.fixture.ts";
import type { MachineSessionRegistry } from "./machineSession.ts";
import {
  SERVER_BROWSER_DISABLED_POLL_MS,
  SERVER_BROWSER_POLL_MS,
  serverBrowserPicture,
  useServerBrowserTabs,
} from "./serverBrowser.ts";
import { getTransport, setTransport } from "./transport.ts";

let page: Page;
let savedTransport: ReturnType<typeof getTransport>;

beforeEach(() => {
  page = openPage();
  savedTransport = getTransport();
  jest.useFakeTimers();
});

afterEach(async () => {
  jest.useRealTimers();
  setTransport(savedTransport);
  await page.close();
  jest.restoreAllMocks();
});

function hostingSessions(machineId: string): MachineSessionRegistry {
  const socket = {
    hostsBrowser: () => true,
    offersBrowserDownload: () => false,
    on: () => () => {},
  };
  return {
    peek: (id: string) => id === machineId ? { socket } : undefined,
    retainMachines: () => {},
    closeAll: () => {},
  } as unknown as MachineSessionRegistry;
}

function Harness({ machineId, sessions }: { machineId: string; sessions: MachineSessionRegistry }) {
  const state = useServerBrowserTabs(machineId, sessions);
  return createElement("output", null, state === null ? "none" : String(state.tabs.length));
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

test("drains 404 no_server_browser bodies and backs off polling to SERVER_BROWSER_DISABLED_POLL_MS", async () => {
  const responses: Response[] = [];
  const requested: string[] = [];
  setTransport({
    ...savedTransport,
    fetch: async (input) => {
      requested.push(String(input));
      const response = new Response(
        JSON.stringify({ error: { code: "no_server_browser", message: "This PC runs no browser of its own" } }),
        { status: 404, headers: { "content-type": "application/json" } },
      );
      responses.push(response);
      return response;
    },
  });

  await page.render(createElement(Harness, { machineId: "p620", sessions: hostingSessions("p620") }));
  await flushMicrotasks();

  expect(requested).toHaveLength(2);
  expect(responses.every((response) => response.bodyUsed)).toBe(true);
  expect(page.one("output").textContent).toBe("none");

  // Still backed off well past the normal 4 s poll interval.
  await act(async () => { jest.advanceTimersByTime(SERVER_BROWSER_POLL_MS * 5); });
  await flushMicrotasks();
  expect(requested).toHaveLength(2);

  // Polls again once SERVER_BROWSER_DISABLED_POLL_MS has elapsed.
  await act(async () => { jest.advanceTimersByTime(SERVER_BROWSER_DISABLED_POLL_MS); });
  await flushMicrotasks();
  expect(requested).toHaveLength(4);
  expect(responses.every((response) => response.bodyUsed)).toBe(true);
});

test("drains non-JSON error response bodies and keeps polling at SERVER_BROWSER_POLL_MS", async () => {
  const responses: Response[] = [];
  let calls = 0;
  setTransport({
    ...savedTransport,
    fetch: async () => {
      calls += 1;
      const response = new Response("Bad Gateway", { status: 502, headers: { "content-type": "text/plain" } });
      responses.push(response);
      return response;
    },
  });

  await page.render(createElement(Harness, { machineId: "p620", sessions: hostingSessions("p620") }));
  await flushMicrotasks();
  expect(calls).toBe(2);
  expect(responses.every((response) => response.bodyUsed)).toBe(true);

  await act(async () => { jest.advanceTimersByTime(SERVER_BROWSER_POLL_MS); });
  await flushMicrotasks();
  expect(calls).toBe(4);
  expect(responses.every((response) => response.bodyUsed)).toBe(true);
});

test("serverBrowserPicture cancels unread bodies on non-OK and non-JPEG responses", async () => {
  let cancelled = 0;
  const makeResponse = (status: number, contentType: string) => new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("not a jpeg"));
        controller.close();
      },
      cancel() {
        cancelled += 1;
      },
    }),
    { status, headers: { "content-type": contentType } },
  );

  let mode = 0;
  setTransport({
    ...savedTransport,
    fetch: async () => mode === 0 ? makeResponse(404, "application/json") : makeResponse(200, "text/plain"),
  });

  expect(await serverBrowserPicture("p620", "t1")).toBeNull();
  mode = 1;
  expect(await serverBrowserPicture("p620", "t1")).toBeNull();
  await Promise.resolve();
  expect(cancelled).toBe(2);
});
