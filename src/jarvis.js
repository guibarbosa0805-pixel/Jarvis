import './wa-compat.js';
import {
  makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  downloadMediaMessage,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcodeTerminal from 'qrcode-terminal';
import QRCode from 'qrcode';
import { existsSync, unlinkSync, renameSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeStatus } from './status.js';
import { createStore } from './store.js';
import { createBrain } from './gemini.js';
import { createMemory } from './memory.js';
import { hasLink, MAX_SPOKEN_CHARS } from './voice.js';
import { pushToDesktop, approveDesktopRequest } from './desktop.js';
import { setGroupTransport } from './groups.js';
import { handleGroupMessage, recordIncomingGroupMessage } from './group-assistant.js';

// Grupos onde o Jarvis participa (pra postar convites/resumos que a pessoa pedir).
setGroupTransport({
  async list() {
    if (!sock) throw new Error('O WhatsApp do Jarvis não está conectado agora.');
    const all = await sock.groupFetchAllParticipating();
    return Object.values(all).map((g) => ({ jid: g.id, name: g.subject }));
  },
  async send(jid, text) {
    if (!sock) throw new Error('O WhatsApp do Jarvis não está conectado agora.');
    return sock.sendMessage(jid, { text: toWhatsappMarkdown(text) });
  },
});
import { findPersonByJid, addOrTouchPending, markPendingNotified, addPerson, updatePerson, findDefaultGeminiKey } from './people.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = `${__dirname}/..`;
const AUTH_DIR = `${ROOT}/auth/jarvis`;
const QR_PNG_PATH = `${ROOT}/qr-jarvis.png`;
const STATUS_KEY = 'jarvis';
const TAG = '[jarvis]';
const logger = pino({ level: 'silent' });
// "Jarvis:" em fonte Unicode sans-serif bold — identifica o remetente em toda
// mensagem, já que o contato pode não ter o nome "Jarvis" salvo/configurado.
const JARVIS_LABEL = '𝗝𝗮𝗿𝘃𝗶𝘀:';

const MEDIA_TIMEOUT_MS = 90000;
const PAIRING_RE = /^conectar\s+(?:o\s+)?(?:meu\s+)?(?:computador|pc|app)\D{0,3}(\d{6})$/i;

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const PENDING_NOTICE =
  'Oi! Ainda não fui liberado pra conversar com você. Avisei o administrador — assim que ele te aprovar, a gente continua por aqui. 🙂';

/** Números do próprio Jarvis (telefone e LID), pra saber quando ele foi marcado num grupo. */
function jarvisIdentity() {
  const ids = new Set();
  for (const jid of [sock?.user?.id, sock?.user?.lid]) {
    const n = String(jid || '').split(/[:@]/)[0];
    if (n) ids.add(n);
  }
  return ids;
}

// Mensagens já tratadas (por id), pra uma mesma mensagem não ser respondida duas vezes.
const handledIds = new Set();
function alreadyHandled(msg) {
  const id = msg.key?.id;
  if (!id) return false;
  if (handledIds.has(id)) return true;
  handledIds.add(id);
  if (handledIds.size > 500) handledIds.delete(handledIds.values().next().value);
  return false;
}

/** Recebida há menos de 10 min (as que chegaram enquanto o Jarvis reiniciava). */
function isRecentMessage(msg) {
  const ts = Number(msg.messageTimestamp?.low ?? msg.messageTimestamp ?? 0) * 1000;
  return ts > 0 && Date.now() - ts < 10 * 60 * 1000;
}

function isGroupOrBroadcast(jid) {
  return jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter');
}

function extractText(msg) {
  const m = msg.message;
  if (!m) return null;
  return m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || m.videoMessage?.caption || null;
}

const brains = new Map();

function getBrain(person) {
  if (!brains.has(person.id)) {
    brains.set(
      person.id,
      createBrain({
        apiKey: person.geminiApiKey,
        model: person.geminiModel,
        displayName: person.displayName,
        store: createStore(person.id),
        memory: createMemory(person.id),
        channelLabel: 'no WhatsApp',
        personId: person.id,
      }),
    );
  }
  return brains.get(person.id);
}

export { getBrain };

/** Número do WhatsApp do Jarvis (só dígitos), pra o app abrir a conversa certa. */
export function getJarvisNumber() {
  return sock?.user?.id?.split(/[:@]/)[0] || process.env.JARVIS_NUMBER || '';
}

/** Descarta a sessão em memória de uma pessoa (chamado ao editar/remover). */
export function forgetBrain(personId) {
  brains.delete(personId);
}

let sock = null;
let consecutiveFailures = 0;
const MAX_CONSECUTIVE_FAILURES = 6;

async function setTyping(jid, on) {
  try {
    await sock?.sendPresenceUpdate(on ? 'composing' : 'paused', jid);
  } catch {
    // indicador de "digitando" é só cosmético
  }
}

function errorNotice(err, what) {
  const overloaded = err?.status === 503 || /UNAVAILABLE|high demand/i.test(String(err?.message));
  if (overloaded) return 'O serviço de IA está com muita demanda agora 🙃 tenta de novo em um minutinho.';
  if (err?.timeout) return 'O serviço de IA está lento demais agora e não respondeu a tempo 🙃 tenta de novo em um minutinho.';
  return what ? `Deu um erro ao processar ${what} 🙃 tenta de novo.` : 'Deu um erro aqui do meu lado 🙃 tenta de novo.';
}

// WhatsApp usa *um asterisco* pra negrito e não tem títulos: converte o markdown
// que o modelo às vezes escreve (**negrito**, # título).
export function toWhatsappMarkdown(text) {
  return text.replace(/\*\*(.+?)\*\*/g, '*$1*').replace(/^#{1,6}\s+/gm, '');
}

export async function sendToPerson(jid, text) {
  if (!sock) throw new Error('Jarvis não está conectado.');
  const whatsappText = toWhatsappMarkdown(text);
  return sock.sendMessage(jid, { text: `${JARVIS_LABEL} ${whatsappText}` });
}

/**
 * Mensagem que o Jarvis manda por conta própria (resumo, lembrete): vai pro WhatsApp, aparece
 * também no app do computador e, se `remember`, entra no histórico da conversa.
 */
export async function sendProactive(person, text, { remember = false } = {}) {
  await sendToPerson(person.jid, text);
  pushToDesktop(person.id, { type: 'chat', reply: text });
  if (remember) getBrain(person).recordProactive(text).catch(() => {});
}

/** Copia no WhatsApp uma troca feita no app do computador (a não ser que a pessoa tenha desligado). */
export async function mirrorDesktopExchange(person, userText, replyText) {
  if (person.mirrorDesktop === false || !sock) return;
  const quoted = userText.length > 300 ? `${userText.slice(0, 300)}...` : userText;
  await sendToPerson(person.jid, `💻 _No computador_\n*Você:* ${quoted}\n\n${replyText}`);
}

/**
 * Responde por voz quando a pessoa mandou áudio ou pediu áudio; cai pra texto se a
 * resposta tiver link, for longa demais ou o TTS falhar (cota, instabilidade).
 */
async function deliverReply(person, brain, { text: reply, voice, deferred = [] }, { preferVoice = false } = {}) {
  // Ações pro computador (ex: música) começam depois da fala, estimada pelo tamanho do áudio (~32 kbps).
  const pushDeferred = (delayMs) => {
    if (deferred.length) setTimeout(() => deferred.forEach((action) => pushToDesktop(person.id, action)), delayMs);
  };

  if ((preferVoice || voice) && !hasLink(reply) && reply.length <= MAX_SPOKEN_CHARS) {
    try {
      const ogg = await withTimeout(brain.speak(reply), MEDIA_TIMEOUT_MS, 'Tempo esgotado gerando a voz');
      if (ogg) {
        await sock.sendMessage(person.jid, { audio: ogg, mimetype: 'audio/ogg; codecs=opus', ptt: true });
        pushDeferred((ogg.length * 8) / 32 + 1500);
        return;
      }
    } catch (err) {
      console.error(`${TAG} [${person.id}] Voz indisponível, respondendo em texto:`, err?.message || err);
    }
  }
  await sendToPerson(person.jid, reply);
  pushDeferred(0);
}

/** Encerra a conexão atual (usado antes de reparear). Não falha se já estiver parada. */
export function stopJarvisConnection() {
  try {
    sock?.end?.(new Error('stopped for repair'));
  } catch {
    // ignore
  }
  sock = null;
  consecutiveFailures = 0;
}

export async function startJarvisConnection() {
  const events = new EventEmitter();

  // Mostra "digitando..." pra pessoa enquanto o Jarvis processa (com retentativas
  // do Gemini a resposta pode levar alguns segundos).
  function onGuarded(event, handler) {
    events.on(event, async (person, ...args) => {
      await setTyping(person.jid, true);
      try {
        await handler(person, ...args);
      } finally {
        await setTyping(person.jid, false);
      }
    });
  }
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  async function connect() {
    const { version } = await fetchLatestBaileysVersion();
    sock = makeWASocket({ version, auth: state, logger });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;
      if (qr) {
        console.log(`\n${TAG} Escaneie o QR code no WhatsApp do número do Jarvis:\n`);
        qrcodeTerminal.generate(qr, { small: true });
        const tmpPath = `${QR_PNG_PATH}.tmp`;
        QRCode.toFile(tmpPath, qr, { width: 640, margin: 3 })
          .then(() => renameSync(tmpPath, QR_PNG_PATH))
          .catch((err) => console.error(`${TAG} Erro ao gerar QR:`, err.message));
        writeStatus(STATUS_KEY, { state: 'qr' });
      }
      if (connection === 'open') {
        console.log(`${TAG} Conectado ao WhatsApp.`);
        consecutiveFailures = 0;
        if (existsSync(QR_PNG_PATH)) unlinkSync(QR_PNG_PATH);
        writeStatus(STATUS_KEY, { state: 'connected', pairingCode: null, error: null });
      }
      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;
        if (loggedOut) {
          console.error(`${TAG} Sessão desconectada pelo celular. Use "Reparear" no painel pra gerar um novo QR.`);
          writeStatus(STATUS_KEY, { state: 'logged_out' });
          return;
        }
        // Nunca desiste: uma queda de rede de madrugada não pode deixar o Jarvis fora até alguém
        // reiniciar. A espera cresce até 5 min entre tentativas (só "deslogado" exige o QR de novo).
        consecutiveFailures++;
        const backoffMs = consecutiveFailures <= MAX_CONSECUTIVE_FAILURES
          ? Math.min(consecutiveFailures * 3000, 30000)
          : Math.min(300000, (consecutiveFailures - MAX_CONSECUTIVE_FAILURES + 1) * 30000);
        const detail = `${consecutiveFailures} falhas seguidas (code ${statusCode})`;
        console.log(`${TAG} Conexão perdida (code ${statusCode}), tentando de novo em ${Math.round(backoffMs / 1000)}s... [${detail}]`);
        writeStatus(STATUS_KEY, { state: 'reconnecting', error: consecutiveFailures > MAX_CONSECUTIVE_FAILURES ? detail : null });
        setTimeout(connect, backoffMs);
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify' && type !== 'append') return;

      for (const msg of messages) {
        if (!msg.message || msg.key.fromMe) continue;
        if (type === 'append' && !isRecentMessage(msg)) continue;
        if (alreadyHandled(msg)) continue;
        const jid = msg.key.remoteJid;
        // Grupo vinculado: responde só quando chamarem o Jarvis (modo grupo, sem dados pessoais).
        if (jid?.endsWith('@g.us')) {
          try {
            recordIncomingGroupMessage(msg); // só se o dono ligou o histórico desse grupo
          } catch (err) {
            console.error(`${TAG} Erro ao guardar mensagem do grupo:`, err?.message || err);
          }
          handleGroupMessage(msg, {
            jarvisIds: jarvisIdentity(),
            reply: (text, quoted) => sock.sendMessage(jid, { text: toWhatsappMarkdown(text) }, { quoted: quoted || msg }),
          }).catch((err) => console.error(`${TAG} Erro no grupo:`, err?.message || err));
          continue;
        }
        if (!jid || isGroupOrBroadcast(jid)) continue;

        let person = findPersonByJid(jid);
        if (!person) {
          const defaults = findDefaultGeminiKey();
          if (defaults) {
            person = addPerson({
              jid,
              displayName: msg.pushName || jid.split('@')[0],
              geminiApiKey: defaults.apiKey,
              geminiModel: defaults.model,
            });
            console.log(`${TAG} Pessoa nova auto-registrada: ${person.displayName} (${jid})`);
          } else {
            // Sem nenhuma chave Gemini disponível ainda em lugar nenhum — não dá
            // pra auto-registrar. Fica como pendente até alguém ser aprovado
            // manualmente (o que destrava o auto-registro pros próximos).
            const entry = addOrTouchPending(jid, msg.pushName || '');
            console.log(`${TAG} Contato pendente (sem chave Gemini configurada): ${entry.pushName || jid} (${jid})`);
            if (!entry.notified) {
              try {
                await sendToPerson(jid, PENDING_NOTICE);
                markPendingNotified(jid);
              } catch (err) {
                console.error(`${TAG} Erro ao avisar contato pendente:`, err.message);
              }
            }
            continue;
          }
        }

        updatePerson(person.id, { lastMessageAt: new Date().toISOString() });

        const audioMsg = msg.message.audioMessage;
        if (audioMsg) {
          try {
            const buffer = await downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
            events.emit('audio', person, buffer, audioMsg.mimetype || 'audio/ogg');
          } catch (err) {
            console.error(`${TAG} Erro ao baixar áudio de ${person.id}:`, err.message);
          }
          continue;
        }

        const imageMsg = msg.message.imageMessage;
        if (imageMsg) {
          try {
            const buffer = await downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
            events.emit('image', person, buffer, imageMsg.mimetype || 'image/jpeg', imageMsg.caption || '');
          } catch (err) {
            console.error(`${TAG} Erro ao baixar imagem de ${person.id}:`, err.message);
          }
          continue;
        }

        const stickerMsg = msg.message.stickerMessage;
        if (stickerMsg) {
          try {
            const buffer = await downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
            events.emit('image', person, buffer, stickerMsg.mimetype || 'image/webp', '', 'sticker');
          } catch (err) {
            console.error(`${TAG} Erro ao baixar figurinha de ${person.id}:`, err.message);
          }
          continue;
        }

        const text = extractText(msg);
        if (!text) continue;
        events.emit('message', person, text);
      }
    });
  }

  await connect();

  onGuarded('message', async (person, text) => {
    console.log(`${TAG} [${person.id}] Recebido: ${text}`);
    try {
      // "conectar computador 123456" vindo do app: liga o PC a esta pessoa, sem passar pelo modelo.
      const pairing = PAIRING_RE.exec(text.trim());
      if (pairing && approveDesktopRequest(pairing[1], person.id)) {
        await sendToPerson(person.jid, `Pronto, ${person.displayName}! Seu computador está conectado. Pode falar comigo por lá também, é a mesma conversa.`);
        return;
      }
      const brain = getBrain(person);
      await deliverReply(person, brain, await brain.converse(text));
    } catch (err) {
      console.error(`${TAG} [${person.id}] Erro ao responder:`, err);
      try {
        await sendToPerson(person.jid, errorNotice(err));
      } catch {
        // ignore secondary failure
      }
    }
  });

  onGuarded('audio', async (person, buffer, mimeType) => {
    console.log(`${TAG} [${person.id}] Áudio recebido, transcrevendo...`);
    try {
      const brain = getBrain(person);
      const transcript = await withTimeout(
        brain.transcribeAudio(buffer, mimeType),
        MEDIA_TIMEOUT_MS,
        'Tempo esgotado transcrevendo o áudio',
      );
      if (!transcript) {
        await sendToPerson(person.jid, 'Não consegui entender o áudio — pode tentar de novo ou mandar em texto?');
        return;
      }
      console.log(`${TAG} [${person.id}] Transcrito: ${transcript}`);
      const result = await withTimeout(brain.converse(transcript), MEDIA_TIMEOUT_MS, 'Tempo esgotado respondendo');
      await deliverReply(person, brain, result, { preferVoice: true });
    } catch (err) {
      console.error(`${TAG} [${person.id}] Erro ao processar áudio:`, err);
      try {
        await sendToPerson(person.jid, errorNotice(err, 'o áudio'));
      } catch {
        // ignore secondary failure
      }
    }
  });

  onGuarded('image', async (person, buffer, mimeType, caption, kind) => {
    const isSticker = kind === 'sticker';
    console.log(`${TAG} [${person.id}] ${isSticker ? 'Figurinha' : 'Imagem'} recebida${caption ? ` (legenda: ${caption})` : ''}.`);
    try {
      const brain = getBrain(person);
      const defaultPrompt = isSticker
        ? 'A pessoa mandou essa figurinha. Reaja de forma natural e bem-humorada ao que ela mostra/diz, em uma ou duas frases, e volte pro assunto se fizer sentido.'
        : 'Olha essa imagem e me diz o que acha — se tiver algo pra agendar, já sugere.';
      const prompt = caption || defaultPrompt;
      console.log(`${TAG} [${person.id}] Imagem: ${(buffer.length / 1024).toFixed(0)} KB`);
      const reply = await withTimeout(
        brain.handleIncomingMessage(prompt, { data: buffer.toString('base64'), mimeType }),
        MEDIA_TIMEOUT_MS,
        'Tempo esgotado processando a imagem',
      );
      await sendToPerson(person.jid, reply);
    } catch (err) {
      console.error(`${TAG} [${person.id}] Erro ao processar imagem:`, err);
      try {
        await sendToPerson(person.jid, errorNotice(err, 'a imagem'));
      } catch {
        // ignore secondary failure
      }
    }
  });

  return { events };
}
