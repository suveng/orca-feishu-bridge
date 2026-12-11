/**
 * Regression for the accessor move in @larksuiteoapi/node-sdk 1.77: element
 * content went from `cardkit.v1.card.element.content` to
 * `cardkit.v1.cardElement.content`, which made every /card/update die with
 * "Cannot read properties of undefined (reading content)" before any HTTP
 * call. The bridge must resolve either location, keep the REST payload shape,
 * and fail with a clear error naming both paths (never a bare TypeError) if an
 * SDK exposes neither. The real-Client test fails loudly if a future SDK move
 * breaks the accessor this code relies on.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import * as lark from "@larksuiteoapi/node-sdk";
import { createSdkCardKitApi, resolveElementContent } from "../src/card-kit.ts";

test("real lark Client: the resolved element-content accessor is a function", () => {
  // No network: constructing the client and resolving the accessor is offline.
  const client = new lark.Client({ appId: "cli_regression", appSecret: "regression-secret" });
  const content = resolveElementContent(client);
  assert.equal(typeof content, "function");
  // The factory wires it without throwing, so /card/update has a live method.
  const api = createSdkCardKitApi(client);
  assert.equal(typeof api.putContent, "function");
});

/** Fake SDK client; `content` is a `this`-using method so binding is exercised. */
function fakeClient({ modern = false, legacy = false } = {}) {
  const calls = [];
  const v1 = { card: {} };
  if (modern) {
    v1.cardElement = {
      marker: "cardElement",
      content(payload) {
        calls.push({ via: this.marker, payload });
        return Promise.resolve({ code: 0, msg: "ok" });
      },
    };
  }
  if (legacy) {
    v1.card.element = {
      marker: "card.element",
      content(payload) {
        calls.push({ via: this.marker, payload });
        return Promise.resolve({ code: 0, msg: "ok" });
      },
    };
  }
  return { client: { cardkit: { v1 } }, calls };
}

const expectedPayload = {
  path: { card_id: "card-1", element_id: "content" },
  data: { content: "hello **world**", sequence: 3, uuid: "card-1_3" },
};

test("putContent prefers cardkit.v1.cardElement.content when both accessors exist", async () => {
  const { client, calls } = fakeClient({ modern: true, legacy: true });
  const api = createSdkCardKitApi(client);
  const res = await api.putContent("card-1", "content", "hello **world**", 3, "card-1_3");
  assert.deepEqual(res, { code: 0, msg: "ok" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].via, "cardElement");
  assert.deepEqual(calls[0].payload, expectedPayload);
});

test("putContent falls back to the legacy card.element.content accessor", async () => {
  const { client, calls } = fakeClient({ legacy: true });
  const api = createSdkCardKitApi(client);
  const res = await api.putContent("card-1", "content", "hello **world**", 3, "card-1_3");
  assert.deepEqual(res, { code: 0, msg: "ok" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].via, "card.element");
  assert.deepEqual(calls[0].payload, expectedPayload);
});

test("a client with neither accessor fails with a clear error naming both paths, not a TypeError", () => {
  const { client } = fakeClient();
  assert.throws(
    () => createSdkCardKitApi(client),
    (error) => {
      assert.ok(error instanceof Error);
      assert.notEqual(error.name, "TypeError");
      assert.match(error.message, /cardkit\.v1\.cardElement\.content/);
      assert.match(error.message, /cardkit\.v1\.card\.element\.content/);
      return true;
    },
  );
  // Even a completely empty client gets the same clear error.
  assert.throws(() => resolveElementContent({}), /cardkit\.v1\.cardElement\.content/);
  assert.throws(() => createSdkCardKitApi({}), /cardkit\.v1\.card\.element\.content/);
});

test("create / settings / update still go through cardkit.v1.card", async () => {
  const calls = [];
  const client = {
    cardkit: {
      v1: {
        cardElement: { content: async () => ({ code: 0 }) },
        card: {
          create: async (payload) => {
            calls.push({ op: "create", payload });
            return { data: { card_id: "c1" }, code: 0 };
          },
          settings: async (payload) => {
            calls.push({ op: "settings", payload });
            return { code: 0 };
          },
          update: async (payload) => {
            calls.push({ op: "update", payload });
            return { code: 0 };
          },
        },
      },
    },
    im: {
      message: {
        reply: async (payload) => {
          calls.push({ op: "reply", payload });
          return { data: { message_id: "om_1" }, code: 0 };
        },
      },
    },
  };
  const api = createSdkCardKitApi(client);

  const created = await api.createCard({ body: "x" });
  assert.equal(created.card_id, "c1");
  assert.deepEqual(calls[0].payload, { data: { type: "card_json", data: JSON.stringify({ body: "x" }) } });

  await api.putSettings("c1", { config: { streaming_mode: false } }, 2, "u2");
  assert.deepEqual(calls[1], {
    op: "settings",
    payload: {
      path: { card_id: "c1" },
      data: { settings: JSON.stringify({ config: { streaming_mode: false } }), sequence: 2, uuid: "u2" },
    },
  });

  await api.putCard("c1", { body: "y" }, 3, "u3");
  assert.deepEqual(calls[2], {
    op: "update",
    payload: {
      path: { card_id: "c1" },
      data: { card: { type: "card_json", data: JSON.stringify({ body: "y" }) }, sequence: 3, uuid: "u3" },
    },
  });

  const sent = await api.replyCard("om_in", "c1");
  assert.equal(sent.message_id, "om_1");
  assert.deepEqual(calls[3].payload, {
    path: { message_id: "om_in" },
    data: { msg_type: "interactive", content: JSON.stringify({ type: "card", data: { card_id: "c1" } }) },
  });
});