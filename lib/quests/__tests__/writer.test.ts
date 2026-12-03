/**
 * Who publishes the day.
 *
 * The day's state is written with a plain overwrite, so exactly one
 * deployment may hold the job. These tests pin the two halves that matter
 * during the move off Vercel: that the flag decides it, and that forgetting
 * the flag leaves the old behaviour alone rather than standing the writer
 * down without saying so.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { isWriter } from "@/lib/quests/today";

/** Runs `body` with the environment set as given, then puts it back. */
function withEnv(env: Record<string, string | undefined>, body: () => void): void {
  const before: Record<string, string | undefined> = {};
  for (const key of Object.keys(env)) {
    before[key] = process.env[key];
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  try {
    body();
  } finally {
    for (const key of Object.keys(before)) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  }
}

test("the flag turns the writer on wherever it runs", () => {
  withEnv({ QUEST_WRITER: "1", VERCEL_ENV: undefined }, () => {
    assert.equal(isWriter(), true, "QUEST_WRITER=1 writes, Vercel or not");
  });
  withEnv({ QUEST_WRITER: "true", VERCEL_ENV: undefined }, () => {
    assert.equal(isWriter(), true, "'true' is accepted as well as '1'");
  });
});

test("the flag turns the writer off even on production Vercel", () => {
  withEnv({ QUEST_WRITER: "0", VERCEL_ENV: "production" }, () => {
    assert.equal(isWriter(), false, "handing the job away has to actually work");
  });
});

test("unset, the old rule still decides", () => {
  withEnv({ QUEST_WRITER: undefined, VERCEL_ENV: "production" }, () => {
    assert.equal(isWriter(), true, "a deploy that forgets the variable keeps writing");
  });
  withEnv({ QUEST_WRITER: undefined, VERCEL_ENV: "preview" }, () => {
    assert.equal(isWriter(), false, "a preview build still must not publish");
  });
  withEnv({ QUEST_WRITER: undefined, VERCEL_ENV: undefined }, () => {
    assert.equal(isWriter(), false, "a laptop with the production URL still must not publish");
  });
});

test("an empty value counts as unset, not as off", () => {
  // A platform that defines the variable without a value should not silently
  // stop the day being published.
  withEnv({ QUEST_WRITER: "", VERCEL_ENV: "production" }, () => {
    assert.equal(isWriter(), true);
  });
  withEnv({ QUEST_WRITER: "  ", VERCEL_ENV: "production" }, () => {
    assert.equal(isWriter(), true);
  });
});

test("two deployments cannot both be the writer by accident", () => {
  // The whole point of the flag: the box and Vercel read the same code, so
  // the only thing separating them must be the value we set.
  const box = () => withEnv({ QUEST_WRITER: "0", VERCEL_ENV: undefined }, () => {
    assert.equal(isWriter(), false);
  });
  const vercel = () => withEnv({ QUEST_WRITER: "1", VERCEL_ENV: "production" }, () => {
    assert.equal(isWriter(), true);
  });
  box();
  vercel();
});
