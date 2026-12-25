import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import { dropThreadContext, THREAD_CONTEXT_DROP_EVENT } from "~/components/chat/threadContextDrag";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { dispatchSnapShotComposerFocus } from "~/lib/desktopSnapShot";
import { getRouter } from "~/router";
import {
  addThreadToPopoutWindow,
  closeAllThreadPopouts,
  openThreadPopout,
  popoutsInWindow,
  useThreadPopoutStore,
} from "~/threadPopoutStore";
import type { ThreadRouteTarget } from "~/threadRoutes";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";
import { EMPTY_LAYOUT, paneCount, type SplitLayout } from "./splitLayout";
import { dropSplitDrag } from "./splitDrag";
import { useSplitViewStore } from "./splitViewStore";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// Pop-outs are desktop-only; the pane drag handle is checked as the desktop build renders it.
vi.mock("~/threadPopoutStore", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  threadPopoutsSupported: true,
}));

const STORAGE_KEY = "t3code:split-view:v1";
const OTHER_PROJECT_ID = ProjectId.make("project-other");

const server = (threadId: string): ThreadRouteTarget => ({
  kind: "server",
  threadRef: scopeThreadRef(ENVIRONMENT_ID, threadId as never),
});

const pathOf = (threadId: string) => `/${ENVIRONMENT_ID}/${threadId}`;

function layoutOf(targets: ReadonlyArray<ThreadRouteTarget>, activeIndex: number): SplitLayout {
  return {
    columns: targets.map((target, index) => ({
      id: `column-${index}`,
      size: 1 / targets.length,
      panes: [{ id: `pane-${index}`, target, size: 1 }],
    })),
    activePaneId: `pane-${activeIndex}`,
  };
}

async function openSplit(options: {
  threads: ReadonlyArray<FakeThread>;
  layout: SplitLayout;
  route: string;
}) {
  await page.viewport(1600, 1000);
  await using stack = new AsyncDisposableStack();
  stack.defer(() => {
    closeAllThreadPopouts();
    useSplitViewStore.setState({ layout: EMPTY_LAYOUT });
    localStorage.removeItem(STORAGE_KEY);
  });
  stack.use(
    installFakeEnvironment(options.threads, {
      acceptCommands: true,
      extraProjects: [{ id: OTHER_PROJECT_ID, title: "other" }],
    }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  useSplitViewStore.setState({ layout: options.layout });
  const router = getRouter(createMemoryHistory({ initialEntries: [options.route] }));
  await router.load();
  stack.use(await render(<AppRoot router={router} />, { router: false }));
  return { app: stack.move(), router, threads: options.threads };
}

const paneElement = (id: string) =>
  document.querySelector<HTMLElement>(`[data-split-pane="${id}"]`);
const editorIn = (id: string) =>
  paneElement(id)?.querySelector<HTMLElement>('[data-testid="composer-editor"]') ?? null;
const closeButtonIn = (id: string) =>
  paneElement(id)?.querySelector<HTMLElement>('button[aria-label="Close pane"]') ?? null;
const activePaneId = () => useSplitViewStore.getState().layout.activePaneId;

const twoThreads = () => [threadWithHistory("thread-a", 1), threadWithHistory("thread-b", 1)];
const twoPaneLayout = (activeIndex = 0) =>
  layoutOf([server("thread-a"), server("thread-b")], activeIndex);

it("renders two independent ChatViews for a 2-pane layout", async () => {
  const { app } = await openSplit({
    threads: twoThreads(),
    layout: twoPaneLayout(),
    route: pathOf("thread-a"),
  });
  await using _app = app;

  await vi.waitFor(() => {
    expect(document.querySelectorAll("[data-split-pane]")).toHaveLength(2);
    expect(editorIn("pane-0")).not.toBeNull();
    expect(editorIn("pane-1")).not.toBeNull();
  });
  expect(paneElement("pane-0")?.textContent).toContain("Answer 0 for thread-a.");
  expect(paneElement("pane-1")?.textContent).toContain("Answer 0 for thread-b.");
});

it("typing in one pane's composer leaves the other empty", async () => {
  const { app } = await openSplit({
    threads: twoThreads(),
    layout: twoPaneLayout(),
    route: pathOf("thread-a"),
  });
  await using _app = app;
  await vi.waitFor(() => expect(editorIn("pane-1")).not.toBeNull());

  await userEvent.click(editorIn("pane-0")!);
  await userEvent.keyboard("hello from a");

  await vi.waitFor(() => expect(editorIn("pane-0")?.textContent).toContain("hello from a"));
  expect(editorIn("pane-1")?.textContent ?? "").not.toContain("hello");
});

it("every pane renders a close button, and an inactive one closes its own pane", async () => {
  const { app, router } = await openSplit({
    threads: twoThreads(),
    layout: twoPaneLayout(),
    route: pathOf("thread-a"),
  });
  await using _app = app;

  await vi.waitFor(() => {
    expect(closeButtonIn("pane-0")).not.toBeNull();
    expect(closeButtonIn("pane-1")).not.toBeNull();
  });

  await userEvent.click(closeButtonIn("pane-1")!);

  await vi.waitFor(() => expect(paneCount(useSplitViewStore.getState().layout)).toBe(0));
  expect(router.history.location.pathname).toBe(pathOf("thread-a"));
});

it("a pane header shows a drag-to-window handle for server panes", async () => {
  const { app } = await openSplit({
    threads: twoThreads(),
    layout: twoPaneLayout(),
    route: pathOf("thread-a"),
  });
  await using _app = app;

  const handleIn = (id: string) =>
    paneElement(id)?.querySelector('button[aria-label="Drag to a new window"]') ?? null;
  await vi.waitFor(() => {
    expect(handleIn("pane-0")).not.toBeNull();
    expect(handleIn("pane-1")).not.toBeNull();
  });
});

it("a pane without a chat header can still be closed", async () => {
  const { app } = await openSplit({
    threads: twoThreads(),
    layout: {
      columns: [
        {
          id: "column-0",
          size: 0.5,
          panes: [{ id: "pane-0", target: server("thread-a"), size: 1 }],
        },
        { id: "column-1", size: 0.5, panes: [{ id: "pane-1", target: null, size: 1 }] },
      ],
      activePaneId: "pane-0",
    },
    route: pathOf("thread-a"),
  });
  await using _app = app;

  await vi.waitFor(() => expect(closeButtonIn("pane-1")).not.toBeNull());
  await userEvent.click(closeButtonIn("pane-1")!);
  await vi.waitFor(() => expect(paneCount(useSplitViewStore.getState().layout)).toBe(0));
});

it("clicking an inactive pane activates it and navigates to its thread", async () => {
  const { app, router } = await openSplit({
    threads: twoThreads(),
    layout: twoPaneLayout(),
    route: pathOf("thread-a"),
  });
  await using _app = app;
  await vi.waitFor(() => expect(editorIn("pane-1")).not.toBeNull());

  await userEvent.click(editorIn("pane-1")!);

  await vi.waitFor(() => {
    expect(router.history.location.pathname).toBe(pathOf("thread-b"));
    expect(activePaneId()).toBe("pane-1");
  });
});

it("closes an inactive pane whose thread goes missing", async () => {
  const threads = [...twoThreads(), threadWithHistory("thread-c", 1)];
  const { app, router } = await openSplit({
    threads,
    layout: layoutOf([server("thread-a"), server("thread-b"), server("thread-c")], 0),
    route: pathOf("thread-a"),
  });
  await using _app = app;
  await vi.waitFor(() => expect(editorIn("pane-2")).not.toBeNull());

  using _deleted = installFakeEnvironment([
    threads[0]!,
    threads[1]!,
    { ...threads[2]!, deleted: true as const },
  ]);

  await vi.waitFor(() => expect(paneElement("pane-2")).toBeNull());
  expect(paneCount(useSplitViewStore.getState().layout)).toBe(2);
  expect(activePaneId()).toBe("pane-0");
  expect(router.history.location.pathname).toBe(pathOf("thread-a"));
});

it("restores the active pane when the route is home", async () => {
  const { app, router } = await openSplit({
    threads: twoThreads(),
    layout: twoPaneLayout(1),
    route: "/",
  });
  await using _app = app;

  await vi.waitFor(() => expect(router.history.location.pathname).toBe(pathOf("thread-b")));
  await vi.waitFor(() => expect(editorIn("pane-1")).not.toBeNull());
  expect(activePaneId()).toBe("pane-1");
  // One replace from "/" to the thread: the history never grew past its first entry.
  expect(router.history.length).toBe(1);
});

it("last pane returns to single view", async () => {
  const { app, router } = await openSplit({
    threads: twoThreads(),
    layout: twoPaneLayout(0),
    route: pathOf("thread-a"),
  });
  await using _app = app;
  await vi.waitFor(() => expect(closeButtonIn("pane-0")).not.toBeNull());

  await userEvent.click(closeButtonIn("pane-0")!);

  await vi.waitFor(() => {
    expect(paneElement("root")).not.toBeNull();
    expect(router.history.location.pathname).toBe(pathOf("thread-b"));
  });
  // Replace, so Back cannot bring a closed pane's thread back into the remaining pane.
  expect(router.history.length).toBe(1);
  expect(document.querySelectorAll("[data-split-pane]")).toHaveLength(1);
  expect(useSplitViewStore.getState().layout).toEqual(EMPTY_LAYOUT);
  await vi.waitFor(() => expect(editorIn("root")).not.toBeNull());
});

function seedDraftPane() {
  const draftId = DraftId.make("draft-promoted");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId);
  return draftId;
}

function promoteDraft(draftId: DraftId, threadId: string) {
  useComposerDraftStore.setState((state) => {
    const { [draftId]: _removed, ...draftThreadsByThreadKey } = state.draftThreadsByThreadKey;
    return {
      draftThreadsByThreadKey,
      promotedDraftRedirects: {
        ...state.promotedDraftRedirects,
        [draftId]: scopeThreadRef(ENVIRONMENT_ID, threadId as never),
      },
    };
  });
}

it("a draft promoted while its pane is inactive becomes a server pane in place", async () => {
  const draftId = seedDraftPane();
  const { app, router } = await openSplit({
    threads: twoThreads(),
    layout: layoutOf([server("thread-a"), { kind: "draft", draftId }], 0),
    route: pathOf("thread-a"),
  });
  await using _app = app;
  await vi.waitFor(() => expect(editorIn("pane-1")).not.toBeNull());

  promoteDraft(draftId, "thread-b");

  await vi.waitFor(() =>
    expect(useSplitViewStore.getState().layout.columns[1]?.panes[0]?.target).toEqual(
      server("thread-b"),
    ),
  );
  expect(activePaneId()).toBe("pane-0");
  expect(router.history.location.pathname).toBe(pathOf("thread-a"));
  expect(paneCount(useSplitViewStore.getState().layout)).toBe(2);
});

it("a promoted draft pane survives a reload", async () => {
  const draftId = seedDraftPane();
  const { app } = await openSplit({
    threads: twoThreads(),
    layout: layoutOf([server("thread-a"), { kind: "draft", draftId }], 0),
    route: pathOf("thread-a"),
  });
  await using _app = app;
  await vi.waitFor(() => expect(editorIn("pane-1")).not.toBeNull());
  promoteDraft(draftId, "thread-b");
  await vi.waitFor(() =>
    expect(useSplitViewStore.getState().layout.columns[1]?.panes[0]?.target).toEqual(
      server("thread-b"),
    ),
  );

  // The store is module state, so a reload is its persisted snapshot read back into it.
  const snapshot = localStorage.getItem(STORAGE_KEY)!;
  useSplitViewStore.setState({ layout: EMPTY_LAYOUT });
  localStorage.setItem(STORAGE_KEY, snapshot);
  await useSplitViewStore.persist.rehydrate();

  expect(useSplitViewStore.getState().layout.columns[1]?.panes[0]?.target).toEqual(
    server("thread-b"),
  );
});

it("two panes do not both handle a paste or a global shortcut", async () => {
  const { app } = await openSplit({
    threads: twoThreads(),
    layout: twoPaneLayout(1),
    route: pathOf("thread-b"),
  });
  await using _app = app;
  await vi.waitFor(() => {
    expect(editorIn("pane-0")).not.toBeNull();
    expect(editorIn("pane-1")).not.toBeNull();
  });

  // A stray paste goes to the composer of the active pane only, not the first pane mounted.
  const data = new DataTransfer();
  data.setData("text/plain", "pasted text");
  document.body.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
  );
  await vi.waitFor(() => expect(editorIn("pane-1")?.textContent).toContain("pasted text"));
  expect(editorIn("pane-0")?.textContent ?? "").not.toContain("pasted");

  // The window-wide focus request lands in the active pane, not the last pane mounted.
  await userEvent.click(editorIn("pane-0")!);
  await vi.waitFor(() => expect(activePaneId()).toBe("pane-0"));
  (document.activeElement as HTMLElement | null)?.blur();
  dispatchSnapShotComposerFocus();
  await vi.waitFor(() =>
    expect(paneElement("pane-0")?.contains(document.activeElement)).toBe(true),
  );
  expect(paneElement("pane-1")?.contains(document.activeElement)).toBe(false);
});

it("dragging a sidebar thread to a pane's right edge opens it in a new column", async () => {
  const { app } = await openSplit({
    threads: [...twoThreads(), threadWithHistory("thread-c", 1)],
    layout: twoPaneLayout(),
    route: pathOf("thread-a"),
  });
  await using _app = app;
  await vi.waitFor(() => expect(editorIn("pane-1")).not.toBeNull());

  // Without app CSS the panes stack, so bring the pane's middle into the viewport.
  paneElement("pane-1")!.scrollIntoView({ block: "center" });
  const rect = paneElement("pane-1")!.getBoundingClientRect();
  const point = { x: rect.right - 4, y: Math.min(rect.top + rect.height / 2, innerHeight / 2) };
  const navigate = vi.fn();
  const item = {
    kind: "thread",
    threadRef: scopeThreadRef(ENVIRONMENT_ID, "thread-c" as never),
  } as const;
  const handled = dropSplitDrag(point, item, { onNew: () => Promise.resolve(null), navigate });

  expect(handled).toBe(true);
  expect(paneCount(useSplitViewStore.getState().layout)).toBe(3);
  expect(navigate).toHaveBeenCalledWith(server("thread-c"));
  await vi.waitFor(() => expect(document.querySelectorAll("[data-split-pane]")).toHaveLength(3));
});

it("dropping on a composer attaches context, no new pane", async () => {
  const { app } = await openSplit({
    threads: twoThreads(),
    layout: twoPaneLayout(),
    route: pathOf("thread-a"),
  });
  await using _app = app;
  await vi.waitFor(() => expect(editorIn("pane-1")).not.toBeNull());

  const composer = paneElement("pane-1")!.querySelector<HTMLElement>("[data-thread-context-drop]");
  expect(composer).not.toBeNull();
  const received = vi.fn();
  composer!.scrollIntoView({ block: "center" });
  composer!.addEventListener(THREAD_CONTEXT_DROP_EVENT, received);
  const rect = composer!.getBoundingClientRect();
  const point = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, "thread-a" as never);
  const navigate = vi.fn();

  const split = dropSplitDrag(
    point,
    { kind: "thread", threadRef },
    { onNew: () => Promise.resolve(null), navigate },
  );
  expect(split).toBe(false);
  expect(dropThreadContext(point, [threadRef])).toBe(true);

  expect(received).toHaveBeenCalledTimes(1);
  expect(navigate).not.toHaveBeenCalled();
  expect(paneCount(useSplitViewStore.getState().layout)).toBe(2);
});

/** An unsent draft; `own` makes it the one New thread opens in its project. */
function seedDraft(id: string, project: "render" | "other", own: boolean) {
  const projectId = project === "render" ? PROJECT_ID : OTHER_PROJECT_ID;
  const draftId = DraftId.make(id);
  const threadId = ThreadId.make(`${id}-thread`);
  const projectRef = scopeProjectRef(ENVIRONMENT_ID, projectId);
  useComposerDraftStore
    .getState()
    .setLogicalProjectDraftThreadId(
      `${ENVIRONMENT_ID}:/workspace/${project}`,
      projectRef,
      draftId,
      {
        threadId,
        ...(own ? {} : { unmapped: true }),
      },
    );
  return { draftId, threadRef: scopeThreadRef(ENVIRONMENT_ID, threadId) };
}

const projectOf = (draftId: DraftId) =>
  useComposerDraftStore.getState().getDraftSession(draftId)?.projectId;

async function pickOtherProject(pane: () => HTMLElement | null | undefined) {
  const chip = await vi.waitFor(() => {
    const trigger = pane()?.querySelector<HTMLElement>("[data-draft-project-trigger]");
    expect(trigger).toBeTruthy();
    return trigger!;
  });
  const view = chip.ownerDocument;
  chip.focus();
  chip.click();
  const option = await vi.waitFor(() => {
    const found = [...view.querySelectorAll<HTMLElement>('[role="option"]')].find((candidate) =>
      candidate.textContent?.includes("other"),
    );
    expect(found).toBeTruthy();
    return found!;
  });
  option.click();
  await vi.waitFor(() => expect(pane()?.textContent).toContain("other"));
}

const ownDraft = () => seedDraft("draft-main", "other", true).draftId;

it.each([
  { main: "a thread", split: false, prompt: "", open: () => ({ layout: EMPTY_LAYOUT }) },
  { main: "split threads", split: true, prompt: "", open: () => ({ layout: twoPaneLayout(0) }) },
  {
    main: "the picked project's draft",
    split: false,
    prompt: "typed text",
    open: () => ({ layout: EMPTY_LAYOUT, route: `/draft/${ownDraft()}` }),
  },
  {
    main: "a split with the picked project's draft",
    split: true,
    prompt: "",
    open: () => ({
      layout: layoutOf([server("thread-a"), { kind: "draft", draftId: ownDraft() }], 0),
    }),
  },
])("a project picked in a pop-out leaves the main window on $main", async (row) => {
  useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
  const { layout, route = pathOf("thread-a") } = { route: undefined, ...row.open() };
  const popped = seedDraft("draft-popped", "render", false);
  const beside = seedDraft("draft-beside", "render", false);
  if (row.prompt) useComposerDraftStore.getState().setPrompt(popped.draftId, row.prompt);
  const { app, router } = await openSplit({ threads: twoThreads(), layout, route });
  await using _app = app;
  await openThreadPopout(popped.threadRef, () => import("~/components/threadPopoutChat"));
  const [popout] = useThreadPopoutStore.getState().popouts;
  if (row.split) addThreadToPopoutWindow(popout!.name, beside.threadRef);
  const drafts = () => Object.keys(useComposerDraftStore.getState().draftThreadsByThreadKey);
  const before = drafts();

  await pickOtherProject(() =>
    popout!.window.document.querySelector<HTMLElement>(`[data-popout-pane="${popout!.key}"]`),
  );

  expect(projectOf(popped.draftId)).toBe(OTHER_PROJECT_ID);
  expect(projectOf(beside.draftId)).toBe(PROJECT_ID);
  expect(router.history.location.pathname).toBe(route);
  expect(useSplitViewStore.getState().layout).toEqual(layout);
  expect(popoutsInWindow(popout!.name)).toHaveLength(row.split ? 2 : 1);
  expect(drafts()).toEqual(before);
});

it("a pop-out keeps its draft when the draft moves to another machine", async () => {
  useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
  const popped = seedDraft("draft-popped", "render", false);
  const { app } = await openSplit({
    threads: twoThreads(),
    layout: EMPTY_LAYOUT,
    route: pathOf("thread-a"),
  });
  await using _app = app;
  await openThreadPopout(popped.threadRef, () => import("~/components/threadPopoutChat"));
  const { document: view } = useThreadPopoutStore.getState().popouts[0]!.window;
  const editor = () => view.querySelector('[data-testid="composer-editor"]');
  await vi.waitFor(() => expect(editor()).not.toBeNull());
  const before = editor();

  const projectRef = scopeProjectRef(EnvironmentId.make("elsewhere"), OTHER_PROJECT_ID);
  await act(async () =>
    useComposerDraftStore.getState().setDraftThreadContext(popped.draftId, { projectRef }),
  );

  expect(useThreadPopoutStore.getState().popouts).toHaveLength(1);
  expect(editor()).toBe(before);
});

it("a project picked in a split pane changes that pane, not the pane already on that project", async () => {
  useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
  const picked = seedDraft("draft-picked", "render", true);
  const other = seedDraft("draft-other", "other", true);
  const layout = layoutOf(
    [
      { kind: "draft", draftId: other.draftId },
      { kind: "draft", draftId: picked.draftId },
    ],
    1,
  );
  const { app, router } = await openSplit({
    threads: twoThreads(),
    layout,
    route: `/draft/${picked.draftId}`,
  });
  await using _app = app;

  await pickOtherProject(() => paneElement("pane-1"));

  expect(projectOf(picked.draftId)).toBe(OTHER_PROJECT_ID);
  expect(projectOf(other.draftId)).toBe(OTHER_PROJECT_ID);
  expect(router.history.location.pathname).toBe(`/draft/${picked.draftId}`);
  expect(useSplitViewStore.getState().layout).toEqual(layout);
});

const popoutOf = (threadId: string) =>
  useThreadPopoutStore.getState().popouts.find((popout) => popout.threadRef.threadId === threadId);

/** Opens each group of threads as one pop-out window, each on a screen of its own. */
async function openPopouts(...windows: ReadonlyArray<ReadonlyArray<string>>) {
  for (const [index, [first, ...rest]] of windows.entries()) {
    const refOf = (id: string) => scopeThreadRef(ENVIRONMENT_ID, ThreadId.make(id));
    await openThreadPopout(refOf(first!), () => import("~/components/threadPopoutChat"));
    const { name, window: view } = popoutOf(first!)!;
    Object.defineProperty(view, "screenX", { value: window.screenX + 10_000 * (index + 1) });
    for (const id of rest) addThreadToPopoutWindow(name, refOf(id));
  }
}

/** Drags a pop-out pane's handle to a point of a window's page, where null is empty desktop. */
async function dragPane(threadId: string, to: { view: Window; x: number; y: number } | null) {
  const { window: view, key } = popoutOf(threadId)!;
  const handle = await vi.waitFor(() => {
    const found = view.document.querySelector<HTMLElement>(
      `[data-popout-pane="${key}"] button[aria-label="Drag to move the pane"]`,
    );
    expect(found).not.toBeNull();
    return found!;
  });
  handle.setPointerCapture = () => {};
  handle.hasPointerCapture = () => true;
  const frame = (of: Window) => {
    const left = (of.outerWidth - of.innerWidth) / 2;
    return { x: of.screenX + left, y: of.screenY + of.outerHeight - of.innerHeight - left };
  };
  const init = {
    bubbles: true,
    clientX: to ? to.x + frame(to.view).x - frame(view).x : -50_000,
    clientY: to ? to.y + frame(to.view).y - frame(view).y : 0,
  };
  handle.dispatchEvent(new PointerEvent("pointermove", init));
  handle.dispatchEvent(new PointerEvent("pointerup", init));
}

const rightEdge = (view: Window, pane: Element) => {
  pane.scrollIntoView({ block: "center" });
  const rect = pane.getBoundingClientRect();
  const y = Math.min(rect.top + rect.height / 2, view.innerHeight / 2);
  return { view, x: rect.right - 4, y };
};

const windowsOf = () => {
  const windows = new Map<string, string[]>();
  for (const { name, threadRef } of useThreadPopoutStore.getState().popouts)
    windows.set(name, [...(windows.get(name) ?? []), threadRef.threadId]);
  return [...windows.values()];
};

const threads = () => ["a", "b", "c", "d"].map((id) => threadWithHistory(`thread-${id}`, 1));

it("a pop-out's only session drags beside a pane of the main window", async () => {
  const { app, router } = await openSplit({
    threads: threads(),
    layout: twoPaneLayout(0),
    route: pathOf("thread-a"),
  });
  await using _app = app;
  await openPopouts(["thread-c"]);

  await dragPane("thread-c", rightEdge(window, paneElement("pane-1")!));

  await vi.waitFor(() => expect(router.history.location.pathname).toBe(pathOf("thread-c")));
  const targets = useSplitViewStore.getState().layout.columns.map((c) => c.panes[0]!.target);
  expect(targets).toEqual([server("thread-a"), server("thread-b"), server("thread-c")]);
  expect(windowsOf()).toEqual([]);
});

it("a pop-out dropped on the main window away from any pane returns there", async () => {
  const { app, router } = await openSplit({
    threads: threads(),
    layout: EMPTY_LAYOUT,
    route: pathOf("thread-a"),
  });
  await using _app = app;
  await openPopouts(["thread-c"]);
  const composer = document.querySelector<HTMLElement>("[data-thread-context-drop]")!;
  composer.scrollIntoView({ block: "center" });
  const rect = composer.getBoundingClientRect();

  await dragPane("thread-c", { view: window, x: rect.left + rect.width / 2, y: rect.top + 5 });

  await vi.waitFor(() => expect(router.history.location.pathname).toBe(pathOf("thread-c")));
  expect(windowsOf()).toEqual([]);
});

it("a session drags from one pop-out window to another, and out to its own", async () => {
  const { app, router } = await openSplit({
    threads: threads(),
    layout: EMPTY_LAYOUT,
    route: pathOf("thread-a"),
  });
  await using _app = app;
  await openPopouts(["thread-b", "thread-c"], ["thread-d"]);
  const other = popoutOf("thread-d")!;
  const pane = () => other.window.document.querySelector(`[data-popout-pane="${other.key}"]`)!;
  await vi.waitFor(() => expect(pane()).not.toBeNull());

  await dragPane("thread-c", rightEdge(other.window, pane()));
  expect(windowsOf()).toEqual([["thread-b"], ["thread-d", "thread-c"]]);

  // The last session of a window takes the window with it.
  await dragPane("thread-b", rightEdge(other.window, pane()));
  expect(windowsOf()).toEqual([["thread-d", "thread-c", "thread-b"]]);

  await dragPane("thread-c", null);
  await vi.waitFor(() => expect(windowsOf()).toEqual([["thread-d", "thread-b"], ["thread-c"]]));
  expect(router.history.location.pathname).toBe(pathOf("thread-a"));
});

it("a pane dropped where two windows overlap goes to the one in front", async () => {
  const { app, router } = await openSplit({
    threads: threads(),
    layout: EMPTY_LAYOUT,
    route: pathOf("thread-a"),
  });
  await using _app = app;
  await openPopouts(["thread-b"], ["thread-c"], ["thread-d"]);
  const hidden = popoutOf("thread-d")!;
  // This window lies exactly where the main window is.
  for (const side of ["screenX", "screenY", "outerWidth", "outerHeight"] as const)
    Object.defineProperty(hidden.window, side, { value: window[side] });
  for (const side of ["innerWidth", "innerHeight"] as const)
    Object.defineProperty(hidden.window, side, { value: window[side] });
  const composer = document.querySelector<HTMLElement>("[data-thread-context-drop]")!;
  composer.scrollIntoView({ block: "center" });
  const rect = composer.getBoundingClientRect();
  const spot = { view: window, x: rect.left + rect.width / 2, y: rect.top + 5 };

  // The user went to it last, so it covers the main window and takes the pane.
  window.dispatchEvent(new Event("focus"));
  hidden.window.dispatchEvent(new Event("focus"));
  await dragPane("thread-c", spot);
  await vi.waitFor(() => expect(windowsOf()).toEqual([["thread-b"], ["thread-d", "thread-c"]]));

  // The user went back to the main window, which now covers it.
  window.dispatchEvent(new Event("focus"));
  await dragPane("thread-b", spot);
  await vi.waitFor(() => expect(router.history.location.pathname).toBe(pathOf("thread-b")));
  expect(windowsOf()).toEqual([["thread-d", "thread-c"]]);
});

it("a key pressed in a pop-out window reaches only the pane the user works in", async () => {
  const { app } = await openSplit({
    threads: threads(),
    layout: EMPTY_LAYOUT,
    route: pathOf("thread-a"),
  });
  await using _app = app;
  // thread-b mounts first; thread-c, added beside it, is the pane the user works in.
  await openPopouts(["thread-b", "thread-c"]);
  const view = popoutOf("thread-b")!.window.document;
  const editorOf = (threadId: string) =>
    view.querySelector(
      `[data-popout-pane="${popoutOf(threadId)!.key}"] [data-testid="composer-editor"]`,
    );
  await vi.waitFor(() => {
    expect(editorOf("thread-b")).not.toBeNull();
    expect(editorOf("thread-c")).not.toBeNull();
  });

  // A key pressed in a pop-out is an event of its window.
  view.body.dispatchEvent(
    new view.defaultView!.KeyboardEvent("keydown", { key: "x", bubbles: true, cancelable: true }),
  );

  await vi.waitFor(() =>
    expect([editorOf("thread-b")?.textContent, editorOf("thread-c")?.textContent]).toEqual([
      "",
      "x",
    ]),
  );
});

it("a sidebar click on a thread that has its own window leaves the split as it is", async () => {
  const { app, router } = await openSplit({
    threads: threads(),
    layout: twoPaneLayout(0),
    route: pathOf("thread-a"),
  });
  await using _app = app;
  await openPopouts(["thread-c"]);
  await vi.waitFor(() => expect(editorIn("pane-1")).not.toBeNull());
  const row = [...document.querySelectorAll<HTMLElement>("[data-sidebar-row]")].find((candidate) =>
    candidate.getAttribute("data-sidebar-row")?.endsWith("thread-c"),
  );
  const entries = router.history.length;

  row!.click();

  // The click goes to the thread; the split then puts the route back on its active pane.
  await vi.waitFor(() => expect(router.history.length).toBe(entries + 1));
  await vi.waitFor(() => expect(router.history.location.pathname).not.toBe(pathOf("thread-c")));
  expect(router.history.location.pathname).toBe(pathOf("thread-a"));
  expect(useSplitViewStore.getState().layout).toEqual(twoPaneLayout(0));
  expect(windowsOf()).toEqual([["thread-c"]]);
});

it("a draft that has its own window gets no second composer in the main window", async () => {
  useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
  const popped = seedDraft("draft-popped", "render", false);
  const { app, router } = await openSplit({
    threads: twoThreads(),
    layout: EMPTY_LAYOUT,
    route: pathOf("thread-a"),
  });
  await using _app = app;
  await openThreadPopout(popped.threadRef, () => import("~/components/threadPopoutChat"));
  await vi.waitFor(() => expect(editorIn("root")).not.toBeNull());

  await router.navigate({ to: "/draft/$draftId", params: { draftId: popped.draftId } });

  await vi.waitFor(() =>
    expect(paneElement("root")?.textContent).toContain("This thread is in its own window"),
  );
  expect(editorIn("root")).toBeNull();
});
