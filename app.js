"use strict";

const $ = (id) => document.getElementById(id);
const SpeechAPI = window.SpeechRecognition || window.webkitSpeechRecognition;
const AudioAPI = window.AudioContext || window.webkitAudioContext;

const SILENCE_MS = 3000;
const VOICE_RMS = 0.018;
const VOICE_MIN_MS = 90;
const RESTART_MS = 250;
const FINAL_WAIT_MS = 2000;
const FEEDBACK_MS = 2000;

const LINES = [
  "おはようございます、みなさん。",
  "きょうのてんきは、はれです。",
  "おひるのニュースをつたえます。",
  "あしたは、うんどうかいです。",
  "としょしつに、ほんがきました。",
  "きゅうしょくは、カレーです。",
  "こうえんで、さくらがさいた。",
  "らいしゅうは、おんがくかい。",
  "これから、そうじをはじめます。",
  "これで、おしらせをおわります。"
];

const READINGS = [
  ["お早う", "おはよう"], ["皆さん", "みなさん"],
  ["今日", "きょう"], ["天気", "てんき"], ["晴れ", "はれ"],
  ["お昼", "おひる"], ["昼", "ひる"], ["伝えます", "つたえます"],
  ["明日", "あした"], ["運動会", "うんどうかい"],
  ["図書室", "としょしつ"], ["本", "ほん"], ["来ました", "きました"],
  ["給食", "きゅうしょく"], ["公園", "こうえん"], ["桜", "さくら"],
  ["咲いた", "さいた"], ["来週", "らいしゅう"], ["音楽会", "おんがくかい"],
  ["掃除", "そうじ"], ["始めます", "はじめます"], ["初めます", "はじめます"],
  ["お知らせ", "おしらせ"], ["終わります", "おわります"],
  ["終ります", "おわります"]
].sort((a, b) => b[0].length - a[0].length);

let audio, stream, source, analyser, samples;
let session = 0;
let active = null;
let queue = [];
let scores = [];
const notes = new Set();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function show(id) {
  for (const name of ["home", "game", "results"]) {
    $(name).hidden = name !== id;
  }
}

// 1行のまま、お題の実測幅が表示欄に入る最大サイズを探す。
function fitLine() {
  const line = $("line");
  const text = $("line-text");
  const width = line.clientWidth;
  if (width < 3 || !text.textContent) return;

  // 画面が広がったら、CSSの標準サイズから測り直す。
  text.style.fontSize = "";
  const limit = width - 2;
  if (text.getBoundingClientRect().width <= limit) return;

  let min = 1;
  let max = Math.floor(parseFloat(getComputedStyle(line).fontSize));
  while (min < max) {
    const size = Math.ceil((min + max) / 2);
    text.style.fontSize = `${size}px`;
    if (text.getBoundingClientRect().width <= limit) min = size;
    else max = size - 1;
  }
  text.style.fontSize = `${min}px`;
}

if ("ResizeObserver" in window) {
  let previousWidth = -1;
  const observer = new ResizeObserver(([entry]) => {
    const width = entry.contentRect.width;
    if (width === previousWidth) return;
    previousWidth = width;
    fitLine();
  });
  observer.observe($("line"));
}
window.addEventListener("resize", fitLine);
if (document.fonts) document.fonts.ready.then(fitLine);

function pickFive() {
  const pool = [...LINES];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, 5);
}

function normalize(text) {
  let value = text.normalize("NFKC");
  for (const [word, reading] of READINGS) {
    value = value.split(word).join(reading);
  }
  return value
    .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 96))
    .replace(/[\s\p{P}\p{S}]/gu, "");
}

function scoreSpeech(text, line, live = false) {
  const spoken = [...normalize(text)];
  const target = [...normalize(line)];
  if (!spoken.length) return 0;

  // 挿入・削除・置き換えを、それぞれ1文字分の違いとして数える。
  let row = Array.from({ length: target.length + 1 }, (_, j) => j);
  for (let i = 1; i <= spoken.length; i++) {
    const next = [i];
    for (let j = 1; j <= target.length; j++) {
      next[j] = Math.min(
        row[j] + 1,
        next[j - 1] + 1,
        row[j - 1] + Number(spoken[i - 1] !== target[j - 1])
      );
    }
    row = next;
  }

  let end = target.length;
  if (live) {
    // 読み途中は、これから読む部分を減点しない。
    end = 0;
    for (let j = 1; j <= target.length; j++) {
      if (row[j] < row[end] ||
          (row[j] === row[end] &&
           Math.abs(j - spoken.length) < Math.abs(end - spoken.length))) {
        end = j;
      }
    }
  }

  return Math.max(0, Math.round(
    100 * (1 - row[end] / Math.max(spoken.length, end, 1))
  ));
}

function rating(score) {
  if (score >= 95) return "最高！";
  if (score >= 85) return "とてもいいね！";
  if (score >= 70) return "いいね！";
  if (score >= 50) return "ふつう";
  return "がんばろう";
}

function tone(hz, offset, length, type = "sine", volume = .10) {
  if (audio?.state !== "running") return;
  const t = audio.currentTime + offset;
  const osc = audio.createOscillator();
  const gain = audio.createGain();

  osc.type = type;
  osc.frequency.value = hz;
  gain.gain.setValueAtTime(.001, t);
  gain.gain.exponentialRampToValueAtTime(volume, t + .02);
  gain.gain.exponentialRampToValueAtTime(.001, t + length);
  osc.connect(gain).connect(audio.destination);

  notes.add(osc);
  osc.onended = () => {
    notes.delete(osc);
    osc.disconnect();
    gain.disconnect();
  };
  osc.start(t);
  osc.stop(t + length);
}

function stopSounds() {
  for (const osc of notes) {
    try { osc.stop(); } catch {}
  }
  notes.clear();
}

function chime() {
  tone(659, 0, .25);
  tone(880, .14, .40);
}

function fanfare() {
  [523, 659, 784, 1047, 880, 988, 1047, 1319].forEach((hz, i) => {
    tone(hz, i * .28, i === 7 ? 1.04 : .31, "triangle", .12);
  });
  [523, 659, 784].forEach((hz) => tone(hz, 1.96, 1.04, "sine", .055));
}

function stopMic() {
  source?.disconnect();
  analyser?.disconnect();
  stream?.getTracks().forEach((track) => track.stop());
  stream = source = analyser = samples = null;
}

function isCurrent(round) {
  return active === round && round.token === session;
}

function stopRound() {
  const round = active;
  active = null;
  if (!round) return;
  clearTimeout(round.restartTimer);
  clearTimeout(round.finalTimer);
  clearTimeout(round.connectTimer);
  cancelAnimationFrame(round.frame);
  const rec = round.rec;
  round.rec = null;
  try { rec?.abort(); } catch {}
}

function goHome() {
  session++;
  stopRound();
  stopSounds();
  stopMic();
  $("confetti").replaceChildren();
  $("start").disabled = !available;
  $("again").disabled = false;
  $("home-status").textContent = compatibilityMessage;
  $("result-status").textContent = "";
  show("home");
}

function transcript(round) {
  return (round.committed + round.partial).trim();
}

function showTranscript(round) {
  const text = transcript(round);
  const hasText = Boolean(normalize(text));
  const percent = hasText ? scoreSpeech(text, round.line, true) : 0;
  $("heard").textContent = text || "まだ ありません";
  $("meter").value = percent;
  $("live-score").textContent = hasText ? `${percent}%` : "—";
}

function failRecognition(message) {
  stopRound();
  stopMic();
  $("mic-status").textContent = `${message} 「もどる」からやり直してね。`;
}

function recognitionError(code) {
  switch (code) {
    case "not-allowed":
    case "service-not-allowed":
      return "音声認識が許可されていません。SafariとiPadの設定を確認してね。";
    case "network":
      return "音声認識につながりません。インターネット接続を確認してね。";
    case "audio-capture":
      return "マイクの音を取り込めませんでした。";
    case "language-not-supported":
      return "この端末では日本語の音声認識が使えません。";
    default:
      return "音声認識を始められませんでした。";
  }
}

function restartRecognition(round) {
  if (!isCurrent(round) || round.finishing) return;
  clearTimeout(round.restartTimer);
  round.restartTimer = setTimeout(() => startRecognition(round), RESTART_MS);
}

function startRecognition(round) {
  if (!isCurrent(round) || round.finishing || round.rec) return;

  let rec;
  try {
    rec = new SpeechAPI();
    rec.lang = "ja-JP";
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
  } catch {
    failRecognition(recognitionError("unknown"));
    return;
  }

  round.rec = rec;
  const valid = () => isCurrent(round) && round.rec === rec;
  let began = false;

  rec.onstart = () => {
    if (!valid()) return;
    clearTimeout(round.connectTimer);
    began = true;
    round.failedStarts = 0;
    round.ready = true;
    $("mic-status").textContent = round.spoke
      ? "🎙 きいています…"
      : "🎙 きいています。セリフをよんでね！";
  };

  rec.onresult = (event) => {
    if (!valid()) return;
    const parts = Array.from(event.results, (result) => result[0]?.transcript || "");
    round.partial = parts.join("");
    showTranscript(round);
  };

  rec.onerror = (event) => {
    if (!valid()) return;
    // 認識の中断や無言通知だけでは採点しない。
    if (event.error === "no-speech" || event.error === "aborted") return;
    failRecognition(recognitionError(event.error));
  };

  rec.onend = () => {
    if (!valid()) return;
    clearTimeout(round.connectTimer);
    // 終了した区間の文字を保持し、同じお題の続きとして扱う。
    round.committed += round.partial;
    round.partial = "";
    round.rec = null;

    if (round.finishing) {
      completeRound(round);
      return;
    }

    if (!began && ++round.failedStarts >= 3) {
      failRecognition(recognitionError("unknown"));
      return;
    }
    restartRecognition(round);
  };

  try {
    rec.start();
    round.connectTimer = setTimeout(() => {
      if (valid() && !began) failRecognition(recognitionError("unknown"));
    }, 8000);
  } catch {
    round.rec = null;
    if (++round.failedStarts >= 3) failRecognition(recognitionError("unknown"));
    else restartRecognition(round);
  }
}

function watchMic(round, now) {
  if (!isCurrent(round) || round.finishing) return;

  const track = stream?.getAudioTracks()[0];
  if (!track || track.readyState !== "live") {
    failRecognition("マイクが停止しました。");
    return;
  }

  if (round.ready && audio.state === "running" && !document.hidden && !track.muted) {
    // RMS（マイク入力の平均的な音量）を調べる。入力音は再生しない。
    analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    for (const sample of samples) sum += sample * sample;
    const level = Math.sqrt(sum / samples.length);

    // バックグラウンド等で計測できなかった時間は無音に含めない。
    if (round.lastFrame !== null && now - round.lastFrame > 400) {
      round.loudSince = null;
      if (round.spoke) round.lastVoice = now;
    }
    round.lastFrame = now;

    if (level >= VOICE_RMS) {
      round.loudSince ??= now;
      if (now - round.loudSince >= VOICE_MIN_MS) round.spoke = true;
      if (round.spoke) round.lastVoice = now;
    } else {
      round.loudSince = null;
      if (round.spoke && now - round.lastVoice >= SILENCE_MS) {
        finishRound(round);
        return;
      }
    }
  } else {
    round.lastFrame = null;
    round.loudSince = null;
    if (round.spoke) round.lastVoice = now;
  }

  round.frame = requestAnimationFrame((time) => watchMic(round, time));
}

function finishRound(round) {
  if (!isCurrent(round) || round.finishing) return;
  round.finishing = true;
  clearTimeout(round.restartTimer);
  clearTimeout(round.connectTimer);
  $("mic-status").textContent = "ききとった ことばを かくにんしています…";

  if (!round.rec) {
    completeRound(round);
    return;
  }

  // 最後の文字起こしが届くまで待つ。終了通知が来ない場合も進める。
  round.finalTimer = setTimeout(() => completeRound(round), FINAL_WAIT_MS);
  try { round.rec.stop(); } catch {}
}

async function completeRound(round) {
  if (!isCurrent(round)) return;
  const text = transcript(round);
  const { token, index, line } = round;
  stopRound();

  if (!normalize(text)) {
    nextQuestion(token, index, true);
    return;
  }

  const score = scoreSpeech(text, line);
  scores.push({ line, score });
  $("question").style.visibility = "hidden";
  $("rating").textContent = rating(score);
  $("round-score").textContent = `${score}%`;
  $("feedback").hidden = false;
  $("mic-status").textContent = "";
  chime();

  await wait(FEEDBACK_MS);
  if (token !== session) return;

  if (index + 1 === queue.length) showResults();
  else nextQuestion(token, index + 1);
}

function nextQuestion(token, index, retry = false) {
  if (token !== session) return;
  $("countdown").hidden = true;
  $("feedback").hidden = true;
  $("counter").hidden = false;
  $("counter").textContent = `${index + 1} / ${queue.length}`;
  $("line-text").textContent = queue[index];
  $("question").style.visibility = "";
  $("question").hidden = false;
  fitLine();

  $("mic-status").textContent = retry
    ? "ことばが ききとれなかったよ。同じセリフを もう一度よんでね。"
    : "マイクを準備しています…";

  const round = {
    token, index, line: queue[index],
    committed: "", partial: "", rec: null,
    finishing: false, ready: false, spoke: false,
    loudSince: null, lastVoice: null, lastFrame: null,
    restartTimer: 0, finalTimer: 0, connectTimer: 0, frame: 0,
    failedStarts: 0
  };
  active = round;
  showTranscript(round);

  if (retry) {
    round.restartTimer = setTimeout(() => startRecognition(round), 900);
  } else {
    startRecognition(round);
  }

  if (isCurrent(round)) {
    round.frame = requestAnimationFrame((now) => watchMic(round, now));
  }
}

function launchConfetti() {
  const box = $("confetti");
  box.replaceChildren();
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  const colors = ["#f64d95", "#ffbc28", "#26abd5", "#7654d7", "#2cae70"];
  for (let i = 0; i < 70; i++) {
    const piece = document.createElement("i");
    piece.style.left = `${Math.random() * 100}%`;
    piece.style.background = colors[i % colors.length];
    piece.style.setProperty("--duration", `${2 + Math.random()}s`);
    piece.style.setProperty("--delay", `${Math.random() * .45}s`);
    piece.style.setProperty("--drift", `${Math.random() * 150 - 75}px`);
    piece.addEventListener("animationend", () => piece.remove(), { once: true });
    box.append(piece);
  }
}

function showResults() {
  stopMic();
  const average = Math.round(
    scores.reduce((sum, item) => sum + item.score, 0) / scores.length
  );
  $("total").textContent = `${average}%`;
  $("total-rating").textContent = rating(average);
  $("scores").replaceChildren();

  for (const { line, score } of scores) {
    const li = document.createElement("li");
    const row = document.createElement("div");
    const text = document.createElement("span");
    const value = document.createElement("strong");
    row.className = "score-row";
    text.textContent = line;
    value.textContent = `${score}%`;
    row.append(text, value);
    li.append(row);
    $("scores").append(li);
  }

  $("result-status").textContent = "";
  show("results");
  $("result-title").focus({ preventScroll: true });
  fanfare();
  launchConfetti();
}

async function startGame(event) {
  if (!available) return;
  const button = event.currentTarget;
  const fromResults = button.id === "again";
  const status = $(fromResults ? "result-status" : "home-status");
  const token = ++session;

  stopRound();
  stopSounds();
  stopMic();
  $("confetti").replaceChildren();
  button.disabled = true;
  status.textContent = "マイクを準備しています…";

  try {
    // タップの直後に音声とマイクを準備する。
    audio ??= new AudioAPI();
    const resumed = audio.resume().catch(() => {});
    const input = await navigator.mediaDevices.getUserMedia({
      video: false,
      audio: { echoCancellation: true, noiseSuppression: true }
    });

    if (token !== session) {
      input.getTracks().forEach((track) => track.stop());
      return;
    }

    stream = input;
    await resumed;
    if (token !== session) return;
    if (audio.state !== "running") throw new Error("AudioContext not running");

    source = audio.createMediaStreamSource(stream);
    analyser = audio.createAnalyser();
    analyser.fftSize = 1024;
    samples = new Float32Array(analyser.fftSize);
    source.connect(analyser);

    queue = pickFive();
    scores = [];
    $("counter").hidden = true;
    $("question").hidden = true;
    $("feedback").hidden = true;
    $("countdown").hidden = false;
    $("countdown").textContent = "";
    $("mic-status").textContent = "";
    status.textContent = "";
    show("game");
    $("game-title").focus({ preventScroll: true });

    for (const [label, hz, duration] of [
      ["３", 440, 1000],
      ["２", 440, 1000],
      ["１", 440, 1000],
      ["スタート！", 880, 750]
    ]) {
      if (token !== session) return;
      $("countdown").textContent = label;
      tone(hz, 0, .23, "triangle");
      await wait(duration);
    }

    if (token === session) nextQuestion(token, 0);
  } catch (error) {
    if (token !== session) return;
    stopRound();
    stopMic();
    status.textContent = error.name === "NotAllowedError"
      ? "Safariで マイクの使用を許可してから、もう一度ためしてね。"
      : "マイクを準備できませんでした。iPadの設定を確認してね。";
    show(fromResults ? "results" : "home");
  } finally {
    if (token === session) button.disabled = false;
  }
}

let compatibilityMessage = "";
if (!window.isSecureContext) {
  compatibilityMessage = "ゲームを HTTPS のページでひらいてね。";
} else if (!SpeechAPI || !AudioAPI || !navigator.mediaDevices?.getUserMedia) {
  compatibilityMessage = "このブラウザーでは音声認識が使えません。対応するiPadのSafariでひらいてね。";
}
const available = compatibilityMessage === "";

$("start").disabled = !available;
$("home-status").textContent = compatibilityMessage;
$("start").addEventListener("click", startGame);
$("again").addEventListener("click", startGame);
$("back").addEventListener("click", goHome);
window.addEventListener("pagehide", goHome);
