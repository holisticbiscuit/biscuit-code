import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { folderStatusInput, groupThreadsByFolder } from "./changes.logic";

const env = "e1" as EnvironmentId;
const project = "p1" as ProjectId;
const thread = (
  id: string,
  over: Partial<Parameters<typeof groupThreadsByFolder>[0][number]> = {},
) => ({
  id: id as ThreadId,
  title: id,
  environmentId: env,
  projectId: project,
  worktreePath: null,
  archivedAt: null,
  deletedAt: null,
  lineage: {},
  ...over,
});

it("groups threads sharing a folder and skips archived and subagent threads", () => {
  const folders = groupThreadsByFolder(
    [
      thread("a"),
      thread("b"),
      thread("c", { worktreePath: "/wt" }),
      thread("d", { archivedAt: "2026-01-01T00:00:00Z" }),
      thread("e", { lineage: { relationshipToParent: "subagent" } }),
    ],
    [{ id: project, environmentId: env, workspaceRoot: "/root" }],
  );
  expect(folders.map((folder) => [folder.cwd, folder.threads.map((t) => t.id)])).toEqual([
    ["/root", ["a", "b"]],
    ["/wt", ["c"]],
  ]);
});

it("asks for the file list, which the board shows, and for nothing from the remote", () => {
  expect(folderStatusInput("/root")).toEqual({
    cwd: "/root",
    omitWorkingTreeFiles: false,
    includeRemote: false,
  });
});
