/**
 * Attachments land on disk, not in the payload: `<inbox>/<message_id>/<name>`,
 * one entry `{kind, path, name, bytes}` per file. The path is absolute because
 * the Orca run reads it from its own working directory.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { after, test } from "node:test";
import {
  attachmentKind,
  detectImageMime,
  imageFileName,
  isArchiveFile,
  sanitizeAttachmentName,
  saveToInbox,
} from "../src/inbox.ts";
import { collectContext, extractMessageAttachments } from "../src/message-context.ts";

const dirs = [];
function tmpInbox() {
  const dir = mkdtempSync(join(tmpdir(), "orca-bridge-inbox-"));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49]);

test("attachment names cannot escape the inbox directory", () => {
  assert.equal(sanitizeAttachmentName("../../etc/passwd"), "passwd");
  assert.equal(sanitizeAttachmentName("C:\\logs\\app.log"), "app.log");
  assert.equal(sanitizeAttachmentName("..hidden.zip"), "hidden.zip");
  assert.equal(sanitizeAttachmentName(""), "attachment");
  assert.equal(sanitizeAttachmentName("bad:name?.txt"), "badname.txt");
});

test("zip is the only archive kind, everything else is a plain file", () => {
  assert.equal(isArchiveFile("app_logs.zip"), true);
  assert.equal(isArchiveFile("APP_LOGS.ZIP"), true);
  assert.equal(isArchiveFile("logs.tar.gz"), false);
  assert.equal(attachmentKind("a.zip"), "zip");
  assert.equal(attachmentKind("report.pdf"), "file");
});

test("images get an extension because Feishu image keys have none", () => {
  assert.equal(imageFileName(1, "image/png"), "image-1.png");
  assert.equal(imageFileName(2, detectImageMime(PNG)), "image-2.png");
  assert.equal(imageFileName(3, undefined), "image-3.img");
  assert.equal(detectImageMime(Buffer.from("nope")), undefined);
  assert.equal(detectImageMime(Buffer.from("nope"), "image/webp; charset=binary"), "image/webp");
});

test("saveToInbox writes under <inbox>/<message_id>/ and returns an absolute path", () => {
  const inbox = tmpInbox();
  const path = saveToInbox(inbox, "om_1", "../../evil.zip", Buffer.from("zip-bytes"));
  assert.equal(path, join(inbox, "om_1", "evil.zip"));
  assert.equal(readFileSync(path, "utf8"), "zip-bytes");
  assert.ok(path.startsWith(inbox));
  assert.ok(statSync(join(inbox, "om_1")).isDirectory());
});

test("extractMessageAttachments reads image, file and post images", () => {
  assert.deepEqual(extractMessageAttachments({ message_type: "image", content: JSON.stringify({ image_key: "i_1" }) }), [
    { kind: "image", fileKey: "i_1" },
  ]);
  assert.deepEqual(
    extractMessageAttachments({ message_type: "file", content: JSON.stringify({ file_key: "f_1", file_name: "a.zip" }) }),
    [{ kind: "file", fileKey: "f_1", fileName: "a.zip" }],
  );
  const post = {
    message_type: "post",
    content: JSON.stringify({
      post: { zh_cn: { content: [[{ tag: "img", image_key: "i_9" }]] } },
    }),
  };
  assert.deepEqual(extractMessageAttachments(post), [{ kind: "image", fileKey: "i_9" }]);
  assert.deepEqual(extractMessageAttachments({ message_type: "text", content: "not json" }), []);
});

test("collectContext downloads the message's own attachments into the inbox", async () => {
  const inbox = tmpInbox();
  const logs = [];
  const downloads = [];
  const context = await collectContext(
    { message: { message_id: "om_1", content: JSON.stringify({ image_key: "i_1" }), message_type: "image" } },
    {
      getQuotedContext: async () => null,
      download: async (messageId, fileKey, type) => {
        downloads.push({ messageId, fileKey, type });
        return { bytes: PNG, mimeType: "image/png" };
      },
      inboxDir: inbox,
      log: (event, data) => logs.push({ event, ...data }),
    },
  );
  assert.deepEqual(downloads, [{ messageId: "om_1", fileKey: "i_1", type: "image" }]);
  assert.equal(context.attachments.length, 1);
  const [attachment] = context.attachments;
  assert.equal(attachment.kind, "image");
  assert.equal(attachment.name, "image-1.png");
  assert.equal(attachment.bytes, PNG.length);
  assert.equal(attachment.path, join(inbox, "om_1", "image-1.png"));
  assert.ok(attachment.path.split(sep).length > 2);
  assert.equal(readFileSync(attachment.path).length, PNG.length);
  assert.ok(logs.some((entry) => entry.event === "bridge.attachment_saved"));
});

test("collectContext keeps a zip zipped and names it with the original file name", async () => {
  const inbox = tmpInbox();
  const context = await collectContext(
    {
      message: {
        message_id: "om_2",
        message_type: "file",
        content: JSON.stringify({ file_key: "f_1", file_name: "app_logs.zip" }),
      },
    },
    {
      getQuotedContext: async () => null,
      download: async () => ({ bytes: Buffer.from("PK.."), mimeType: "application/zip" }),
      inboxDir: inbox,
      log: () => {},
    },
  );
  assert.equal(context.attachments.length, 1);
  assert.deepEqual(
    { kind: context.attachments[0].kind, name: context.attachments[0].name },
    { kind: "zip", name: "app_logs.zip" },
  );
  assert.equal(context.attachments[0].path, join(inbox, "om_2", "app_logs.zip"));
});

test("collectContext adds the quote and downloads the quoted message's attachments with the parent id", async () => {
  const inbox = tmpInbox();
  const downloads = [];
  const context = await collectContext(
    {
      message: {
        message_id: "om_reply",
        parent_id: "om_parent",
        message_type: "text",
        content: JSON.stringify({ text: "@bot 这个日志怎么报错的" }),
      },
    },
    {
      getQuotedContext: async ({ parentId }) => {
        assert.equal(parentId, "om_parent");
        return {
          msgType: "file",
          text: "（引用了一条 file 消息，内容已按附件下载，见下方附件段落）",
          messageId: "om_parent",
          attachments: [{ kind: "file", fileKey: "f_parent", fileName: "app_logs.zip" }],
        };
      },
      download: async (messageId, fileKey, type) => {
        downloads.push({ messageId, fileKey, type });
        return { bytes: Buffer.from("PK"), mimeType: "application/zip" };
      },
      inboxDir: inbox,
      log: () => {},
    },
  );
  assert.match(context.quote, /引用了一条 file 消息/);
  // The parent message id is what the resource API needs; the current id would 404.
  assert.deepEqual(downloads, [{ messageId: "om_parent", fileKey: "f_parent", type: "file" }]);
  assert.equal(context.attachments.length, 1);
  assert.equal(context.attachments[0].path, join(inbox, "om_parent", "app_logs.zip"));
});

test("a quote that starts with the message itself is not fetched", async () => {
  let called = false;
  const context = await collectContext(
    { message: { message_id: "om_self", root_id: "om_self", content: JSON.stringify({ text: "hi" }), message_type: "text" } },
    {
      getQuotedContext: async () => {
        called = true;
        return null;
      },
      download: async () => ({ bytes: Buffer.alloc(0) }),
      inboxDir: tmpInbox(),
      log: () => {},
    },
  );
  assert.equal(called, false);
  assert.equal(context.quote, undefined);
});

test("a failed download is logged and skipped, not fatal", async () => {
  const logs = [];
  const context = await collectContext(
    {
      message: {
        message_id: "om_3",
        message_type: "file",
        content: JSON.stringify({ file_key: "f_bad", file_name: "broken.zip" }),
      },
    },
    {
      getQuotedContext: async () => null,
      download: async () => {
        throw new Error("feishu said 404");
      },
      inboxDir: tmpInbox(),
      log: (event, data) => logs.push({ event, ...data }),
    },
  );
  assert.deepEqual(context.attachments, []);
  assert.deepEqual(context.errors, ["broken.zip: feishu said 404"]);
  const failure = logs.find((entry) => entry.event === "bridge.attachment_failed");
  assert.equal(failure.error, "feishu said 404");
});
