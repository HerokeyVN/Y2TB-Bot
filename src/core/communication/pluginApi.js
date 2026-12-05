const fs = require("fs");

// Collect an FCA-style attachment (Buffer, readable stream, or file path)
// into a Buffer so it can go through the fbE2EE media senders.
async function attachmentToBuffer(att) {
    if (!att) return null;
    if (Buffer.isBuffer(att)) return att;
    if (typeof att === "string") return fs.readFileSync(att);
    if (typeof att.pipe === "function") {
        const chunks = [];
        for await (const chunk of att) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        return Buffer.concat(chunks);
    }
    if (att.path && typeof att.path === "string") return fs.readFileSync(att.path);
    return null;
}

function sniffImageExt(buf) {
    if (!buf || buf.length < 4) return null;
    if (buf[0] === 0xff && buf[1] === 0xd8) return "jpg";
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "png";
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return "gif";
    return null;
}

// File name for a non-image buffer, from its magic bytes, so fbE2EE routes
// it as the right media kind (an MP3 named .bin would land as a document).
function sniffFileName(buf) {
    if (!buf || buf.length < 4) return "file.bin";
    if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return "audio.mp3"; // ID3 tag
    if (buf[0] === 0xff && (buf[1] === 0xfb || buf[1] === 0xf3 || buf[1] === 0xf2)) return "audio.mp3"; // MPEG frame sync
    if (buf.length > 8 && buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) return "video.mp4"; // ftyp box
    return "file.bin";
}

function isE2EEThread(threadID) {
    if (!threadID) return false;
    const s = String(threadID);
    if (s.includes("@msgr") || s.includes("@g.us") || s.includes(".g.")) return true;
    if (/^\d+$/.test(s)) {
        return !!(global.e2eeThreads && global.e2eeThreads.has(s));
    }
    return false;
}

function isEventE2EE(event, threadID, e2eeClient) {
    if (!e2eeClient) return false;
    const tid = threadID || (event ? event.threadID : undefined);
    if (!tid) return false;
    
    if (event && event.isE2EE) return true;
    if (event && event.type) {
        return event.type.startsWith("e2ee_");
    }
    
    return isE2EEThread(tid);
}

function createEventApi(api, event, e2eeClient, log) {
    return new Proxy(api, {
        get: function (target, prop, receiver) {
            if (prop === "sendMessage") {
                return function (msg, threadID, callback, replyMessageID) {
                    if (typeof callback === "string" || typeof callback === "number") {
                        replyMessageID = callback;
                        callback = null;
                    }
                    
                    const hasAttachment = msg && typeof msg === "object" && msg.attachment;
                    const isE2EE = isEventE2EE(event, threadID, e2eeClient);
                    if (isE2EE) {
                        const input = { threadId: String(threadID) };
                        if (typeof msg === "string") {
                            input.text = msg;
                        } else if (msg && typeof msg === "object") {
                            if (msg.body) input.text = msg.body;
                        }
                        if (replyMessageID) input.replyToMessageId = String(replyMessageID);
                        const attachments = hasAttachment
                            ? (Array.isArray(msg.attachment) ? msg.attachment : [msg.attachment])
                            : [];

                        if (input.text || attachments.length) {
                            return (async () => {
                                let lastRes = null;
                                let batchResults = null;
                                let sentAny = false;
                                let quotePending = !!replyMessageID;
                                if (input.text) {
                                    lastRes = await e2eeClient.sendMessage(input);
                                    sentAny = true;
                                    quotePending = false;
                                }
                                const items = [];
                                for (const att of attachments) {
                                    const buf = await attachmentToBuffer(att).catch(() => null);
                                    if (!buf) continue;
                                    const ext = sniffImageExt(buf);
                                    items.push({ data: buf, fileName: ext ? `image.${ext}` : sniffFileName(buf) });
                                }
                                // Multiple attachments go through sendFiles in one
                                // call: fbE2EE stamps the shared album group metadata
                                // so the app renders them grouped, not as singles.
                                let batchDone = false;
                                if (items.length > 1 && typeof e2eeClient.sendFiles === "function") {
                                    try {
                                        const filesInput = { threadId: String(threadID), attachments: items };
                                        if (quotePending) {
                                            filesInput.replyToMessageId = String(replyMessageID);
                                            quotePending = false;
                                        }
                                        const res = await e2eeClient.sendFiles(filesInput);
                                        if (Array.isArray(res)) {
                                            batchResults = res;
                                            lastRes = res[res.length - 1];
                                        } else {
                                            lastRes = res;
                                        }
                                        sentAny = true;
                                        batchDone = true;
                                    } catch (batchErr) {
                                        if (log && log.warn) log.warn("E2EE", `E2EE batch send failed, sending one by one: ${batchErr.message}`);
                                    }
                                }
                                if (!batchDone) {
                                    for (const item of items) {
                                        try {
                                            const mediaInput = { threadId: String(threadID), data: item.data, fileName: item.fileName };
                                            if (quotePending) {
                                                mediaInput.replyToMessageId = String(replyMessageID);
                                                quotePending = false;
                                            }
                                            if (item.fileName.startsWith("image.")) {
                                                lastRes = await e2eeClient.sendImage(mediaInput);
                                            } else if (item.fileName === "audio.mp3" && typeof e2eeClient.sendAudio === "function") {
                                                mediaInput.mimeType = "audio/mpeg";
                                                lastRes = await e2eeClient.sendAudio(mediaInput);
                                            } else if (item.fileName === "video.mp4" && typeof e2eeClient.sendVideo === "function") {
                                                mediaInput.mimeType = "video/mp4";
                                                lastRes = await e2eeClient.sendVideo(mediaInput);
                                            } else if (typeof e2eeClient.sendFile === "function") {
                                                lastRes = await e2eeClient.sendFile(mediaInput);
                                            } else {
                                                if (log && log.warn) log.warn("E2EE", "Skipped a non-image attachment in E2EE mode.");
                                                continue;
                                            }
                                            sentAny = true;
                                        } catch (attErr) {
                                            if (log && log.warn) log.warn("E2EE", `E2EE attachment send failed: ${attErr.message}`);
                                        }
                                    }
                                }
                                if (!sentAny) throw new Error("Nothing could be sent in E2EE mode");
                                const res = lastRes || {};
                                if (res.messageId && !res.messageID) res.messageID = res.messageId;
                                if (callback) {
                                    if (batchResults && batchResults.length > 1) {
                                        // One callback per sent message: in E2EE each
                                        // attachment is its own message with its own
                                        // ID, and callers register every ID (e.g. to
                                        // unsend the whole album later).
                                        for (const r of batchResults) {
                                            if (r && r.messageId && !r.messageID) r.messageID = r.messageId;
                                            callback(null, r);
                                        }
                                    } else {
                                        callback(null, res);
                                    }
                                }
                                return res;
                            })().catch(err => {
                                // An E2EE send must never fall back to the plaintext
                                // transport; report the failure to the caller instead.
                                if (log && log.warn) log.warn("E2EE", `E2EE send failed: ${err.message}`);
                                if (callback) { callback(err); return; }
                                throw err;
                            });
                        }
                    }

                    return target.sendMessage(msg, threadID, callback, replyMessageID);
                };
            }
            if (prop === "setMessageReaction") {
                return function (reaction, messageID, callback, force) {
                    const isE2EE = isEventE2EE(event, event && event.threadID, e2eeClient);
                    if (isE2EE) {
                        if (typeof e2eeClient.sendReaction === "function") {
                            const threadId = String(event.threadID);
                            const senderJid = event.senderID ? (event.senderID.indexOf("@") === -1 ? event.senderID + "@msgr" : event.senderID) : undefined;
                            return e2eeClient.sendReaction({
                                threadId,
                                messageId: String(messageID),
                                reaction,
                                senderJid
                            })
                            .then(res => {
                                if (callback) callback(null, res);
                                return res;
                            })
                            .catch(err => {
                                if (log && log.warn) log.warn("E2EE", `E2EE reaction failed: ${err.message}`);
                                if (callback) { callback(err); return; }
                                throw err;
                            });
                        } else {
                            if (log && log.warn) log.warn("E2EE", "setMessageReaction is unsupported in E2EE mode. Failing gracefully.");
                            if (callback) callback(new Error("Unsupported in E2EE"));
                            return Promise.resolve();
                        }
                    }
                    return target.setMessageReaction(reaction, messageID, callback, force);
                };
            }
            if (prop === "unsendMessage") {
                return function (messageID, callback) {
                    const isE2EE = isEventE2EE(event, event && event.threadID, e2eeClient);
                    if (isE2EE) {
                        if (typeof e2eeClient.unsendMessage === "function") {
                            const threadId = String(event.threadID);
                            return e2eeClient.unsendMessage({
                                messageId: String(messageID),
                                threadId
                            })
                            .then(res => {
                                if (callback) callback(null, res);
                                return res;
                            })
                            .catch(err => {
                                if (log && log.warn) log.warn("E2EE", `E2EE unsend failed: ${err.message}`);
                                if (callback) { callback(err); return; }
                                throw err;
                            });
                        } else {
                            if (log && log.warn) log.warn("E2EE", "unsendMessage is unsupported in E2EE mode. Failing gracefully.");
                            if (callback) callback(new Error("Unsupported in E2EE"));
                            return Promise.resolve();
                        }
                    }
                    return target.unsendMessage(messageID, callback);
                };
            }
            
            if (prop === "editMessage") {
                return function (text, messageID, callback) {
                    const isE2EE = isEventE2EE(event, event && event.threadID, e2eeClient);
                    if (isE2EE) {
                        if (typeof e2eeClient.editMessage === "function") {
                            const threadId = String(event.threadID);
                            return e2eeClient.editMessage({
                                threadId,
                                messageId: String(messageID),
                                newText: String(text)
                            })
                            .then(res => {
                                if (callback) callback(null, res);
                                return res;
                            })
                            .catch(err => {
                                if (callback) callback(err);
                            });
                        }
                        if (callback) callback(new Error("Unsupported in E2EE"));
                        return Promise.resolve();
                    }
                    return target.editMessage(text, messageID, callback);
                };
            }

            return Reflect.get(target, prop, receiver);
        }
    });
}

module.exports = {
    createEventApi,
    isE2EEThread,
    isEventE2EE
};
