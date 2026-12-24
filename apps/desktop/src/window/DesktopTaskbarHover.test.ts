import { describe, expect, it } from "vite-plus/test";

import { windowsOfTaskbarButton } from "./DesktopTaskbarHover.ts";

const window = (title: string) => ({ title, getTitle: () => title });
const windows = [window("Fix the login page"), window("Release notes"), window("")];

describe("windowsOfTaskbarButton", () => {
  it.each([
    { button: "Biscuit Code - 2 running windows", opens: windows.map((entry) => entry.title) },
    {
      button: "\u200F\u200FBiscuit Code - חלון פועל אחד",
      opens: windows.map((entry) => entry.title),
    },
    { button: "\u200F\u200FRelease notes - חלון פועל אחד", opens: ["Release notes"] },
    { button: "Google Chrome - 1 running window", opens: [] },
  ])("$button", ({ button, opens }) => {
    expect(windowsOfTaskbarButton(button, windows).map((entry) => entry.title)).toEqual(opens);
  });
});
