"use strict";

/* ==========================================================================
   雅思词汇听写 —— 脚本
   本次改动集中在两块：
   1. 语音模块重写：微信/X5 的伪实现不再是「按钮变灰、整页不可用」，
      改为「功能照常 + 顶部黄色提示条」，并补上语音择优、故障转移、看门狗；
   2. 答题与统计逻辑修正：空提交不再计入次数、看答案计入作答、计时不再漂移、
      字母格按词边界断行（长短语不会挤成一行溢出）。
   提示条由脚本自己插入 DOM，HTML 无需改动。
   ========================================================================== */

/* ==================== 语音参数 ==================== */
const DEBUG_SPEECH = false;
const SPEECH_LANG = "en-US";           // 与 PTE DI 一致：美音优先（英音在部分设备上清晰度差）
const SPEECH_RATE = 0.85;
const VOICE_FAIL_TTL = 5 * 60 * 1000;   // 失效语音的拉黑时长
const WATCHDOG_MS = 700;                // 等 onstart 的宽限时间
const MAX_SPEAK_ATTEMPTS = 2;
const FATAL_VOICE_ERRORS = ["voice-unavailable", "synthesis-failed", "language-unavailable"];

/* 每行最多多少个字符（含词间空格）。超过就在词边界处换行，
   避免三词以上的长短语被挤成一行导致横向溢出。 */
const MAX_CHARACTERS_PER_ROW = 16;

/* ==================== 应用状态 ==================== */
let leftWords = {};
let rightWords = {};
let filteredWords = [];
let currentWordIndex = 0;
let currentWordObject = null;
let correctFirstAttempt = 0;
let totalAttempted = 0;
let hasAttemptedCurrent = false;
let answeredCorrectly = false;
let mode = "check";
let timerInterval = null;
let timerSeconds = 0;
let timerRunning = false;
let timerStartAt = 0;
let hasTypedInCurrentList = false;

/* ==================== 语音状态 ==================== */
let rankedVoices = [];                  // 按质量排序的英文语音
let cachedVoiceList = [];               // 最近一次 getVoices() 的完整列表
let voicesLoaded = false;               // getVoices() 是否已经返回过非空结果
const failedVoices = new Map();         // voiceURI -> 拉黑时间戳
let speechSessionId = 0;                // 每次朗读的会话 id，丢弃过期回调
let speechHintShown = false;
let userHasInteracted = false;          // 首屏自动朗读被拦时不该弹报错
let pendingSpeech = null;               // 语音列表未就绪时挂起的朗读请求
let pendingSpeechTimer = null;

const PLACEHOLDERS = {
    left: "-- 剑桥雅思词汇列表 --",
    right: "-- 主题分类词汇列表 --"
};

/* ==================== DOM ==================== */
const themeLeft = document.getElementById("theme-left");
const themeRight = document.getElementById("theme-right");
const letterBoxesDiv = document.getElementById("letter-boxes");
const hiddenInput = document.getElementById("hidden-input");
const speakBtn = document.getElementById("speak-btn");
const actionBtn = document.getElementById("action-btn");
const messageDiv = document.getElementById("message");
const translationDiv = document.getElementById("translation");
const tipDiv = document.getElementById("tip");
const correctSpan = document.getElementById("correct-count");
const totalSpan = document.getElementById("total-attempts");
const accuracySpan = document.getElementById("accuracy");
const showAnswerBtn = document.getElementById("show-answer-btn");
const wordCountSpan = document.getElementById("word-count");
const timerDisplay = document.getElementById("timer-display");

// 记录页面是否被用户操作过（决定「自动播放被拦」要不要提示）
["pointerdown", "keydown", "touchstart"].forEach(type => {
    document.addEventListener(type, () => {
        userHasInteracted = true;
    }, { passive: true });
});

init();

/* ==================== 初始化 ==================== */
async function init() {
    setInteractiveState(false);

    try {
        const response = await fetch("words.json", { cache: "no-store" });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        leftWords = validateWordSet(data.list1, "list1");
        rightWords = validateWordSet(data.list2, "list2");
        populateDropdown(themeLeft, leftWords, PLACEHOLDERS.left);
        populateDropdown(themeRight, rightWords, PLACEHOLDERS.right);
        clearWordDisplay();
    } catch (error) {
        console.error("Error loading words:", error);
        setMessage("词库加载失败。请确认 words.json 与网页在同一目录，并通过静态服务器打开。", "error");
        return;
    }

    setupSpeech();
}

function validateWordSet(wordSet, label) {
    if (!wordSet || typeof wordSet !== "object" || Array.isArray(wordSet)) {
        throw new Error(`${label} must be an object`);
    }
    const normalized = {};
    for (const [theme, words] of Object.entries(wordSet)) {
        if (!Array.isArray(words)) {
            console.warn(`Skipped invalid theme: ${theme}`);
            continue;
        }
        const seen = new Set();
        normalized[theme] = words.flatMap((item, index) => {
            if (!item || typeof item.word !== "string" || !item.word.trim()) {
                console.warn(`Skipped invalid item ${theme}[${index}]`);
                return [];
            }
            const word = item.word.trim();
            const key = word.toLocaleLowerCase("en");
            if (seen.has(key)) {
                console.warn(`Skipped duplicate word in ${theme}: ${word}`);
                return [];
            }
            seen.add(key);
            const variants = Array.isArray(item.variants) ? item.variants : [word];
            const cleanVariants = [...new Set([word, ...variants]
                .filter(v => typeof v === "string" && v.trim())
                .map(v => v.trim()))];
            return [{
                word,
                translation: typeof item.translation === "string" ? item.translation : "",
                tip: typeof item.tip === "string" ? item.tip : "",
                caseSensitive: item.caseSensitive === true,
                variants: cleanVariants
            }];
        });
    }
    return normalized;
}

function populateDropdown(selectElement, wordSet, placeholder) {
    selectElement.innerHTML = "";
    const first = document.createElement("option");
    first.value = "";
    first.disabled = true;
    first.selected = true;
    first.textContent = placeholder;
    selectElement.appendChild(first);
    Object.keys(wordSet).forEach(theme => {
        const option = document.createElement("option");
        option.value = theme;
        option.textContent = theme;
        selectElement.appendChild(option);
    });
}

/* ==================== 事件 ==================== */
themeLeft.addEventListener("change", event => {
    themeRight.value = "";
    loadThemeWords(leftWords[event.target.value] || [], event.target.value);
});

themeRight.addEventListener("change", event => {
    themeLeft.value = "";
    loadThemeWords(rightWords[event.target.value] || [], event.target.value);
});

letterBoxesDiv.addEventListener("click", () => {
    if (!hiddenInput.disabled) hiddenInput.focus();
});

speakBtn.addEventListener("click", () => {
    if (speakBtn.disabled) return;

    // 不支持时也保留可点：点了给出明确原因，比一个灰按钮更有用
    if (!speechIsSupported()) {
        markSpeechUnavailable(isWeChat() ? "wechat" : "browser");
        return;
    }

    if (currentWordObject) speakWord(currentWordObject.word);
});

actionBtn.addEventListener("click", () => {
    if (mode === "check") checkAnswer();
    else if (mode === "next") goToNextWord();
    else if (mode === "restart") restartCurrentTheme();
});

showAnswerBtn.addEventListener("click", revealAnswer);

hiddenInput.addEventListener("input", () => {
    const maxLength = Math.max(...getVariants().map(v => v.length), 1);
    if (hiddenInput.value.length > maxLength) {
        hiddenInput.value = hiddenInput.value.slice(0, maxLength);
    }
    renderLetterBoxes(selectDisplayVariant(hiddenInput.value), hiddenInput.value);
    if (!hasTypedInCurrentList && filteredWords.length) {
        hasTypedInCurrentList = true;
        startTimer();
    }
});

hiddenInput.addEventListener("keydown", event => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    if (mode === "check") checkAnswer();
    else if (mode === "next") goToNextWord();
    else if (mode === "restart") restartCurrentTheme();
});

// 离开页面时清掉排队中的朗读
window.addEventListener("beforeunload", stopSpeech);
document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopSpeech();
});

/* ==================== 出题 ==================== */
function loadThemeWords(wordArray, themeName) {
    filteredWords = wordArray.map(word => ({ ...word, theme: themeName }));
    shuffleArray(filteredWords);
    resetStats();
    resetTimer();
    currentWordIndex = 0;
    updateWordCount();

    if (filteredWords.length) {
        loadWord(0);
    } else {
        clearWordDisplay();
        setMessage("这个词库目前没有有效词汇。", "error");
    }
}

function loadWord(index) {
    currentWordObject = filteredWords[index] || null;
    if (!currentWordObject) return;

    hasAttemptedCurrent = false;
    answeredCorrectly = false;
    mode = "check";

    hiddenInput.value = "";
    hiddenInput.disabled = false;

    actionBtn.disabled = false;
    actionBtn.textContent = "Check";

    showAnswerBtn.disabled = false;
    speakBtn.disabled = false;

    translationDiv.textContent = "";

    tipDiv.textContent = currentWordObject.caseSensitive
        ? "⚠️ 注意：礼拜、月份、国家区分大小写"
        : "";

    setMessage("");

    renderLetterBoxes(currentWordObject.word, "");
    hiddenInput.focus();
    speakWord(currentWordObject.word);
}

function getVariants() {
    return currentWordObject?.variants?.length
        ? currentWordObject.variants
        : (currentWordObject ? [currentWordObject.word] : []);
}

function selectDisplayVariant(input) {
    const variants = getVariants();
    if (!variants.length) return "";
    const normalized = currentWordObject.caseSensitive ? input : input.toLocaleLowerCase("en");
    const prefixMatch = variants.find(variant => {
        const candidate = currentWordObject.caseSensitive ? variant : variant.toLocaleLowerCase("en");
        return candidate.startsWith(normalized);
    });
    if (prefixMatch) return prefixMatch;
    return variants.find(v => v.length === input.length) || currentWordObject.word;
}

/* 把词条按空格拆成若干行，每行不超过 MAX_CHARACTERS_PER_ROW。
   只在词边界断行，绝不把一个单词拆成两行。 */
function groupWordsIntoRows(pattern) {
    const rows = [];
    let row = null;
    let patternIndex = 0;

    pattern.trim().split(/\s+/).forEach((word, wordIndex) => {
        const needsSpace = wordIndex > 0;
        const startIndex = patternIndex + (needsSpace ? 1 : 0);

        if (!row || (!needsSpace && row.text.length) ||
            row.text.length + (needsSpace ? 1 : 0) + word.length > MAX_CHARACTERS_PER_ROW) {
            row = { text: word, startIndex };
            rows.push(row);
        } else {
            row.text += " " + word;
        }

        patternIndex = startIndex + word.length;
    });

    return rows;
}

function renderLetterBoxes(pattern, value) {
    letterBoxesDiv.innerHTML = "";
    if (!pattern) return;

    groupWordsIntoRows(pattern).forEach(({ text, startIndex }) => {
        const row = document.createElement("div");
        row.className = "word-row";
        if (text.length >= 13) row.classList.add("long-row");

        for (let i = 0; i < text.length; i += 1) {
            const character = text[i];
            const patternIndex = startIndex + i;
            const box = document.createElement("span");
            box.className = "letter-box";

            if (character === " ") {
                box.dataset.space = "true";
                box.textContent = value[patternIndex] || "·";
            } else {
                box.textContent = value[patternIndex] || "";
            }

            row.appendChild(box);
        }

        letterBoxesDiv.appendChild(row);
    });
}

/* ==================== 判题 ==================== */
function checkAnswer() {
    if (!currentWordObject || mode !== "check" || answeredCorrectly) return;

    const userAnswer = hiddenInput.value.trim();

    // 空提交不算作答次数，也不再判成「错误」
    if (!userAnswer) {
        setMessage("请先输入答案", "error");
        hiddenInput.focus();
        return;
    }

    tipDiv.textContent = currentWordObject.tip ? `💡 Tip: ${currentWordObject.tip}` : "";

    const firstAttempt = !hasAttemptedCurrent;
    if (firstAttempt) {
        totalAttempted += 1;
        hasAttemptedCurrent = true;
    }

    const matches = getVariants().some(variant => currentWordObject.caseSensitive
        ? userAnswer === variant
        : userAnswer.toLocaleLowerCase("en") === variant.toLocaleLowerCase("en"));

    if (matches) {
        if (firstAttempt) correctFirstAttempt += 1;
        answeredCorrectly = true;
        translationDiv.textContent = currentWordObject.translation;
        setMessage("✅ 正确！", "success");
        mode = "next";
        actionBtn.textContent = currentWordIndex === filteredWords.length - 1 ? "完成" : "下一个";
        hiddenInput.disabled = true;
        showAnswerBtn.disabled = true;
        actionBtn.focus();
    } else {
        const lengths = [...new Set(getVariants().map(v => v.length))];
        const lengthText = lengths.length === 1
            ? `${lengths[0]} 个字符`
            : `${lengths.join(" 或 ")} 个字符`;

        setMessage(lengths.includes(userAnswer.length)
            ? "❌ 错误，再试一次"
            : `长度应为 ${lengthText}`, "error");

        hiddenInput.value = "";
        renderLetterBoxes(currentWordObject.word, "");
        hiddenInput.focus();
    }

    updateStats();
}

function revealAnswer() {
    if (!currentWordObject || showAnswerBtn.disabled) return;

    // 看过答案也算「已作答」，但不计入正确，正确率才不会被高估
    if (!hasAttemptedCurrent) {
        totalAttempted += 1;
        hasAttemptedCurrent = true;
    }

    hiddenInput.value = currentWordObject.word;
    renderLetterBoxes(currentWordObject.word, currentWordObject.word);
    translationDiv.textContent = currentWordObject.translation;
    tipDiv.textContent = currentWordObject.tip ? `💡 Tip: ${currentWordObject.tip}` : "";
    setMessage(`答案：${getVariants().join(" / ")}`, "success");

    answeredCorrectly = true;
    mode = "next";
    hiddenInput.disabled = true;
    showAnswerBtn.disabled = true;
    actionBtn.textContent = currentWordIndex === filteredWords.length - 1 ? "完成" : "下一个";
    actionBtn.focus();

    updateStats();
}

function goToNextWord() {
    if (currentWordIndex >= filteredWords.length - 1) {
        finishSession();
        return;
    }
    currentWordIndex += 1;
    loadWord(currentWordIndex);
}

function finishSession() {
    stopTimer();
    stopSpeech();
    mode = "restart";
    hiddenInput.disabled = true;
    speakBtn.disabled = true;
    showAnswerBtn.disabled = true;
    actionBtn.disabled = false;
    actionBtn.textContent = "重新练习";
    setMessage(
        `🎉 本轮完成！共 ${filteredWords.length} 个词，用时 ${timerDisplay.textContent}。`,
        "success"
    );
    actionBtn.focus();
}

function restartCurrentTheme() {
    if (!filteredWords.length) return;
    shuffleArray(filteredWords);
    resetStats();
    resetTimer();
    currentWordIndex = 0;
    loadWord(0);
}

function clearWordDisplay() {
    currentWordObject = null;
    filteredWords = [];
    currentWordIndex = 0;
    letterBoxesDiv.innerHTML = "";
    hiddenInput.value = "";
    translationDiv.textContent = "";
    tipDiv.textContent = "";
    setMessage("");
    wordCountSpan.textContent = "0";
    setInteractiveState(false);
}

function setInteractiveState(enabled) {
    actionBtn.disabled = !enabled;
    showAnswerBtn.disabled = !enabled;
    hiddenInput.disabled = !enabled;
    // 语音按钮不因「环境不支持」被永久禁用，否则微信里整个练习看起来像坏的
    speakBtn.disabled = !enabled;
    if (!speechIsSupported()) {
        speakBtn.classList.add("is-unavailable");
        speakBtn.title = "当前环境无法朗读，可点右上角 ··· → 在浏览器中打开";
    }
}

function setMessage(text, type = "") {
    messageDiv.textContent = text;
    messageDiv.classList.remove("error", "success");
    if (type) messageDiv.classList.add(type);
}

function resetStats() {
    correctFirstAttempt = 0;
    totalAttempted = 0;
    updateStats();
}

function updateStats() {
    correctSpan.textContent = String(correctFirstAttempt);
    totalSpan.textContent = String(totalAttempted);
    accuracySpan.textContent = totalAttempted
        ? String(Math.round(correctFirstAttempt / totalAttempted * 100))
        : "0";
}

function updateWordCount() {
    wordCountSpan.textContent = String(filteredWords.length);
}

/* ==================== 计时（按真实时间推导，不受定时器漂移影响） ==================== */
function startTimer() {
    if (timerRunning) return;
    timerRunning = true;
    timerStartAt = Date.now() - timerSeconds * 1000;
    timerInterval = window.setInterval(() => {
        const next = Math.floor((Date.now() - timerStartAt) / 1000);
        if (next !== timerSeconds) {
            timerSeconds = next;
            updateTimerDisplay();
        }
    }, 250);
}

function stopTimer() {
    if (timerInterval !== null) window.clearInterval(timerInterval);
    timerInterval = null;
    timerRunning = false;
}

function resetTimer() {
    stopTimer();
    timerSeconds = 0;
    hasTypedInCurrentList = false;
    updateTimerDisplay();
}

function updateTimerDisplay() {
    const minutes = Math.floor(timerSeconds / 60);
    const seconds = timerSeconds % 60;
    timerDisplay.textContent =
        `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function shuffleArray(array) {
    for (let i = array.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        [array[i], array[j]] = [array[j], array[i]];
    }
    return array;
}

/* ==========================================================================
   语音模块
   ========================================================================== */

// 注意：不能写 `"speechSynthesis" in window`。
// 微信 X5 是「属性存在但值是 undefined」的伪实现，那样判断会通过，
// 紧接着 synth.cancel() 抛 TypeError，把整个流程打断。
function speechIsSupported() {
    return typeof window !== "undefined"
        && typeof window.speechSynthesis !== "undefined"
        && window.speechSynthesis !== null
        && typeof window.SpeechSynthesisUtterance !== "undefined";
}

function isWeChat() {
    return /MicroMessenger/i.test(navigator.userAgent || "");
}

function setupSpeech() {
    if (!speechIsSupported()) {
        // 微信这类环境：把原因一次讲清楚，练习流程照常可用
        markSpeechUnavailable(isWeChat() ? "wechat" : "browser");
        return;
    }

    refreshVoices();

    try {
        if (typeof window.speechSynthesis.addEventListener === "function") {
            window.speechSynthesis.addEventListener("voiceschanged", handleVoicesChanged);
        } else {
            window.speechSynthesis.onvoiceschanged = handleVoicesChanged;
        }
    } catch (error) {
        window.speechSynthesis.onvoiceschanged = handleVoicesChanged;
    }
}

// 语音列表到位后，把之前挂起的那一声补发出去
function handleVoicesChanged() {
    refreshVoices();
    flushPendingSpeech();
}

function clearPendingSpeech() {
    pendingSpeech = null;
    if (pendingSpeechTimer !== null) {
        window.clearTimeout(pendingSpeechTimer);
        pendingSpeechTimer = null;
    }
}

function flushPendingSpeech() {
    if (!pendingSpeech) return;

    const pending = pendingSpeech;
    clearPendingSpeech();
    doSpeak(pending.text, pending.sessionId, 1);
}

function refreshVoices() {
    if (!speechIsSupported()) return;

    let voices = [];
    try {
        voices = window.speechSynthesis.getVoices() || [];
    } catch (error) {
        return;
    }

    if (!voices.length) return;   // 还没加载好，等 voiceschanged

    cachedVoiceList = voices;
    voicesLoaded = true;
    rankedVoices = rankEnglishVoices(voices);
    failedVoices.clear();   // 语音列表变了，给之前失败过的语音一次机会

    if (DEBUG_SPEECH) {
        console.info("[speech] ranked:", rankedVoices.map(v =>
            `${v.name} (${v.lang}${v.localService ? ", local" : ", cloud"})`));
    }
}

/* 打分逻辑与 PTE DI 跟读脚本完全一致：
   口音（en-US 优先）→ 本地引擎优先 → 名称关键词 → 排除机械音/趣味音。
   只在页面加载和 voiceschanged 时排序一次，换词时只做一次 filter。 */
const HIGH_QUALITY_HINTS = [
    "natural", "neural", "premium", "enhanced", "online",
    "google", "siri",
    "samantha", "alex", "ava", "allison", "susan", "karen", "moira", "tessa", "serena",
    "aria", "jenny", "guy", "emma", "michelle", "ana", "christopher",
    "eric", "roger", "steffan", "andrew", "brian", "sonia", "ryan", "libby",
];

const LOW_QUALITY_HINTS = [
    "desktop",   // Windows 旧版 SAPI，如 "Microsoft David Desktop"
    "compact",
    "sapi",
    "espeak",
    "e-speak",
    "festival",
    "flite",
    "pico",
    "speech dispatcher",
];

const LEGACY_OR_NOVELTY_HINTS = [
    "albert", "bad news", "bahh", "bells", "boing", "bubbles", "cellos",
    "deranged", "good news", "hologram", "hysterical", "jester", "organ",
    "pipe organ", "superstar", "trinoids", "whisper", "wobble", "zarvox",
    "fred", "junior", "kathy", "ralph", "princess", "agnes", "vicki", "bruce",
];

// 部分引擎返回 en_US / en_gb（下划线），不归一化会掉分档
function normalizeLang(lang) {
    return (lang || "").replace(/_/g, "-").toLowerCase();
}

function hasAnyHint(name, hints) {
    return hints.some(hint => name.includes(hint));
}

function scoreVoice(voice) {
    const name = (voice.name || "").toLowerCase();
    const lang = normalizeLang(voice.lang);
    let score = 0;

    // 1. 语言优先级：en-US 最佳，其余英语次之，非英语大幅降权
    if (lang === "en-us") {
        score += 100;
    } else if (/^en-(gb|au|ca|ie|nz|za|in|sg)$/.test(lang)) {
        score += 80;
    } else if (lang.startsWith("en")) {
        score += 60;
    } else {
        score -= 200;
    }

    const isLowQuality = hasAnyHint(name, LOW_QUALITY_HINTS);

    // 2. 本地引擎优先（无网络往返，首字延迟低）；云端扣分但保留为备选
    if (voice.localService === true) {
        if (!isLowQuality) score += 40;
    } else {
        score -= 30;
    }

    // 3. 名称关键词
    if (hasAnyHint(name, HIGH_QUALITY_HINTS)) score += 50;
    if (isLowQuality) score -= 60;
    if (hasAnyHint(name, LEGACY_OR_NOVELTY_HINTS)) score -= 150;

    // 4. 系统默认语音通常不是最好的
    if (voice.default) score -= 5;

    return score;
}

function rankEnglishVoices(voices) {
    const englishVoices = voices.filter(v => normalizeLang(v.lang).startsWith("en"));
    if (englishVoices.length === 0) return [];

    return englishVoices
        .map(voice => ({ voice, score: scoreVoice(voice) }))
        .sort((a, b) => b.score - a.score)
        .map(entry => entry.voice);
}

function isVoiceFailed(voice) {
    if (!voice || !voice.voiceURI) return false;
    const failedAt = failedVoices.get(voice.voiceURI);
    if (!failedAt) return false;
    if (Date.now() - failedAt > VOICE_FAIL_TTL) {
        failedVoices.delete(voice.voiceURI);
        return false;
    }
    return true;
}

function markVoiceFailed(voice) {
    if (voice && voice.voiceURI) failedVoices.set(voice.voiceURI, Date.now());
}

function getCandidateVoices() {
    return rankedVoices.filter(voice => !isVoiceFailed(voice));
}

// 在缓存列表里重新匹配，避免直接使用可能失效的旧引用
function resolveCurrentVoice(voice) {
    if (!voice) return null;
    return cachedVoiceList.find(v => v.voiceURI === voice.voiceURI) || voice;
}

function stopSpeech() {
    speechSessionId += 1;
    clearPendingSpeech();
    if (!speechIsSupported()) return;
    try {
        window.speechSynthesis.cancel();
    } catch (error) {
        // 伪实现里 cancel 也可能抛错，忽略即可
    }
}

/* 入口：保持同步调用，绝不放进 setTimeout。
   Safari / iOS 要求 speak() 与用户手势在同一调用栈内，
   一旦异步化就会丢瞬时激活，报 not-allowed 且完全没声音。 */
function speakWord(word) {
    if (!word) return;

    if (!speechIsSupported()) {
        markSpeechUnavailable(isWeChat() ? "wechat" : "browser");
        return;
    }

    const synth = window.speechSynthesis;
    const sessionId = ++speechSessionId;

    // 只在真的在播时报 cancel，正常翻词不打断
    try {
        if (synth.speaking || synth.pending || synth.paused) synth.cancel();
    } catch (error) {
        // 忽略实现差异
    }

    // 语音列表还没就绪（Safari / iOS 首次 getVoices() 常为空）：
    // 直接读会落到系统默认音库（可能是中文音库念英文），
    // 所以挂起这一声，等 voiceschanged 再补发，最多等 1.2s。
    if (!voicesLoaded) {
        clearPendingSpeech();
        pendingSpeech = { text: word, sessionId };
        pendingSpeechTimer = window.setTimeout(() => {
            if (!pendingSpeech || pendingSpeech.sessionId !== sessionId) return;
            flushPendingSpeech();
        }, 1200);
        return;
    }

    clearPendingSpeech();
    doSpeak(word, sessionId, 1);
}

function doSpeak(text, sessionId, attempt) {
    if (sessionId !== speechSessionId) return;

    const synth = window.speechSynthesis;
    const candidates = getCandidateVoices();
    const voice = candidates.length ? resolveCurrentVoice(candidates[0]) : null;

    const utterance = new SpeechSynthesisUtterance(text);
    if (voice && voice.lang) {
        utterance.voice = voice;
        utterance.lang = voice.lang;
    } else {
        utterance.lang = SPEECH_LANG;
    }
    utterance.rate = SPEECH_RATE;

    let started = false;

    utterance.onstart = () => {
        started = true;
        hideSpeechHint();   // 能出声就说明环境没问题，撤掉提示
    };

    utterance.onerror = event => {
        const reason = event && event.error;

        // 自己 cancel 导致的中断不算失败
        if (reason === "interrupted" || reason === "canceled") return;

        if (DEBUG_SPEECH) console.warn("[speech] error:", reason, voice && voice.name);

        // 自动播放被拦：点一下就能恢复，不锁按钮
        if (reason === "not-allowed") {
            if (userHasInteracted && sessionId === speechSessionId) {
                setMessage("浏览器拦截了自动朗读，点一下 🔊 即可。", "error");
            }
            return;
        }

        if (FATAL_VOICE_ERRORS.includes(reason)) {
            markVoiceFailed(voice);
            if (attempt < MAX_SPEAK_ATTEMPTS && sessionId === speechSessionId) {
                doSpeak(text, sessionId, attempt + 1);
                return;
            }
            markSpeechUnavailable(isWeChat() ? "wechat" : "silent");
        }
    };

    try {
        if (synth.paused) synth.resume();
    } catch (error) {
        // 忽略实现差异
    }

    try {
        synth.speak(utterance);
    } catch (error) {
        markSpeechUnavailable(isWeChat() ? "wechat" : "silent");
        return;
    }

    // 看门狗：只认 onstart。
    // 微信 iOS 的伪实现里 synth.speaking 也会返回 true，
    // 拿它当依据会永远判定不出「接口在、但发不出声」。
    window.setTimeout(() => {
        if (started || sessionId !== speechSessionId) return;

        if (attempt < MAX_SPEAK_ATTEMPTS) {
            doSpeak(text, sessionId, attempt + 1);
            return;
        }

        // 接口在、但始终没 onstart：说「没出声」而不是「不支持」，
        // 否则在某些音频设备异常的机器上会给出错误结论
        markSpeechUnavailable(isWeChat() ? "wechat" : "silent");
    }, WATCHDOG_MS);
}

/* ==================== 提示条（脚本自建，HTML 无需改动） ==================== */
function ensureHintElement() {
    let hint = document.getElementById("speech-hint");
    if (hint) return hint;

    hint = document.createElement("div");
    hint.id = "speech-hint";
    hint.className = "speech-hint";
    hint.hidden = true;

    const text = document.createElement("span");
    text.id = "speech-hint-text";
    hint.appendChild(text);

    const anchor = document.querySelector(".theme-selector")
        || document.querySelector(".word-card")
        || document.querySelector(".container");

    if (anchor && anchor.parentNode) {
        anchor.parentNode.insertBefore(hint, anchor);
    } else {
        document.body.appendChild(hint);
    }

    return hint;
}

function showSpeechHint(kind) {
    const hint = ensureHintElement();
    const textNode = hint.querySelector("#speech-hint-text") || hint;

    // 文案刻意压短：提示条每多一行，矮屏上就要从练习区里挤出来
    if (kind === "wechat") {
        textNode.textContent = "微信不支持朗读，请点右上角 ··· 在浏览器中打开";
    } else if (kind === "blocked") {
        textNode.textContent = "浏览器拦截了自动朗读，点一下 🔊 即可。";
    } else if (kind === "silent") {
        textNode.textContent = "朗读没有出声：请确认系统没有静音，或点一下 🔊 重试。";
    } else {
        textNode.textContent = "当前浏览器不支持朗读，建议改用 Chrome / Edge / Safari。";
    }

    hint.hidden = false;
    speechHintShown = true;
}

function hideSpeechHint() {
    if (!speechHintShown) return;
    const hint = document.getElementById("speech-hint");
    if (hint) hint.hidden = true;
    speechHintShown = false;
}

// 确认这个环境真的发不出声，并给出可执行的下一步
function markSpeechUnavailable(kind) {
    speakBtn.classList.add("is-unavailable");
    speakBtn.title = "当前环境无法朗读，可点右上角 ··· → 在浏览器中打开";

    if (speechHintShown) return;

    showSpeechHint(kind || (isWeChat() ? "wechat" : "browser"));
}
