// 命札ルーレット ゲームエンジン（ホストのブラウザで実行される）
// 状態はプレーンなオブジェクト。Firestore には
//  - 公開情報（rooms/{id}）
//  - 本人だけの秘密情報（rooms/{id}/private/{uid}）
//  - ホストだけの全体状態（rooms/{id}/hostState/state）
// に分けて保存する。

const SUITS = ["♠", "♥", "♦", "♣"];
const RANKS = ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"];

export function createStandardDeck() {
  const cards = [];
  for (const suit of SUITS) {
    for (const rank of RANKS) {
      cards.push({
        id: `${suit}${rank}`,
        label: `${suit}${rank}`,
        isRed: suit === "♥" || suit === "♦",
        isJoker: false,
      });
    }
  }
  return cards;
}

function createJokerCard() {
  return { id: "JOKER", label: "JOKER", isRed: false, isJoker: true };
}

export function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function shuffleDeckRespectingLocks(deck, lockedCardIds) {
  const freeCards = shuffleArray(deck.filter((c) => !lockedCardIds[c.id]));
  const result = new Array(deck.length);
  deck.forEach((card, i) => {
    if (lockedCardIds[card.id]) result[i] = card;
  });
  let cursor = 0;
  for (let i = 0; i < result.length; i++) {
    if (!result[i]) result[i] = freeCards[cursor++];
  }
  return result;
}

function pushLog(state, msg) {
  state.logs.unshift(`[R${state.round}] ${msg}`);
  if (state.logs.length > 80) state.logs.pop();
}

export function cleanName(name, fallback) {
  const cleaned = String(name || "").trim().slice(0, 20);
  return cleaned || fallback;
}

function newPlayer(id, name, isAI, clientId) {
  return {
    id, name, isAI, clientId,
    alive: true, deathCard: null, items: [], peekedCards: [], safePeekInfo: null,
  };
}

export function createState(hostName, hostUid) {
  return {
    phaseScreen: "lobby",
    round: 1,
    turnIndex: 0,
    turnPhase: "draw",
    actedInRound: [],
    players: [newPlayer("p1", cleanName(hostName, "Player 1"), false, hostUid)],
    deck: [],
    discard: [],
    lockedCardIds: {},
    jokerExists: false,
    winnerId: null,
    bannerText: "ルーム作成完了。参加またはAI追加を待っています。",
    logs: [],
  };
}

export function addPlayer(state, name, uid) {
  if (state.phaseScreen !== "lobby" || state.players.length >= 4) return false;
  if (state.players.some((p) => p.clientId === uid)) return false;
  const idx = state.players.length + 1;
  state.players.push(newPlayer(`p${idx}`, cleanName(name, `Player ${idx}`), false, uid));
  return true;
}

export function fillRemainingWithAI(state) {
  while (state.players.length < 4) {
    const idx = state.players.length + 1;
    state.players.push(newPlayer(`p${idx}`, `AI-${idx}`, true, null));
  }
}

function ensureDeckNotEmpty(state) {
  if (state.deck.length > 0 || state.discard.length === 0) return;
  state.round += 1;
  state.deck = shuffleArray(state.discard);
  state.deck.forEach((c) => { if (c.isJoker) c.targetedPlayerId = null; });
  state.discard = [];
  state.lockedCardIds = {};
  state.players.forEach((p) => { p.peekedCards = []; });
  state.bannerText = `山札引き切り！第${state.round}ラウンドへ`;
  pushLog(state, `山札が0枚になったため、捨て札を戻して第${state.round}ラウンドを開始しました。`);
}

function checkGameOver(state) {
  const alive = state.players.filter((p) => p.alive);
  if (alive.length <= 1) {
    state.winnerId = alive[0]?.id ?? null;
    state.turnPhase = "finished";
    state.phaseScreen = "result";
    pushLog(state, `決着！勝者：${alive[0]?.name ?? "なし"}`);
    return true;
  }
  return false;
}

function rollItem(state, player) {
  const canJoker = !state.jokerExists && !state.players.some((p) => p.items.includes("joker"));
  if (canJoker && Math.random() < 0.01) {
    player.items.push("joker");
    return;
  }
  const pool = ["shuffle", "skip", "safe_peek", "lock"];
  player.items.push(pool[Math.floor(Math.random() * pool.length)]);
}

function resolveDraw(state, actor, card, fromSkip = false) {
  const deathOwner = state.players.find((p) => p.deathCard?.id === card.id);
  state.drawSeq = (state.drawSeq || 0) + 1;
  state.lastDrawn = {
    seq: state.drawSeq,
    playerName: actor.name,
    card,
    result: card.isJoker ? "joker" : deathOwner ? "death" : "safe",
  };
  actor.peekedCards = [];
  if (card.isJoker) {
    state.jokerExists = false;
    delete state.lockedCardIds[card.id];
    actor.alive = false;
    state.bannerText = `${fromSkip ? "スキップ先で" : ""}${actor.name} が JOKER を引いて即脱落！（消滅）`;
    pushLog(state, `${actor.name} がジョーカーを引いて即脱落しました。`);
    return;
  }
  delete state.lockedCardIds[card.id];
  state.discard.push(card);
  if (deathOwner) {
    actor.alive = false;
    state.bannerText = `${actor.name} が ${card.label}（${deathOwner.name}の命札）を引いて即脱落！`;
    pushLog(state, `${actor.name} が ${card.label} を引いて即脱落しました。`);
    return;
  }
  actor.peekedCards = state.deck.slice(0, 3);
  state.bannerText = `${actor.name} は ${card.label} を引いてセーフ！残り3枚を透視しました。`;
  pushLog(state, `${actor.name} は ${card.label} を引き、生き残りました。`);
}

// 管理者チート用: 山札の先頭が命札・ジョーカーなら、安全な札と入れ替える
function ensureSafeTopCard(state, actor) {
  const isDanger = (c) =>
    c.isJoker || state.players.some((p) => p.deathCard?.id === c.id);
  const top = state.deck[0];
  if (!top || !isDanger(top)) return;
  // 狙って仕込まれたジョーカーはチートでも回避できない（アイテムでの回避は可能）
  if (top.isJoker && top.targetedPlayerId && actor && top.targetedPlayerId === actor.id) return;
  const safeIdx = state.deck.findIndex((c, i) => i > 0 && !isDanger(c));
  if (safeIdx !== -1) {
    [state.deck[0], state.deck[safeIdx]] = [state.deck[safeIdx], state.deck[0]];
    return;
  }
  // 山札が危険札だけなら、捨て札の安全な札と入れ替える
  const discardIdx = state.discard.findIndex((c) => !isDanger(c));
  if (discardIdx !== -1) {
    [state.deck[0], state.discard[discardIdx]] =
      [state.discard[discardIdx], state.deck[0]];
  }
}

function applyItem(state, actor, itemKey, payload = {}, opts = {}) {
  const idx = actor.items.indexOf(itemKey);
  if (idx === -1) return false;

  if (itemKey === "shuffle") {
    actor.items.splice(idx, 1);
    state.deck = shuffleDeckRespectingLocks(state.deck, state.lockedCardIds);
    state.deck.forEach((c) => { if (c.isJoker) c.targetedPlayerId = null; });
    actor.peekedCards = [];
    state.bannerText = `【公開】${actor.name} がシャッフルを使用！`;
    pushLog(state, `【公開】${actor.name} がシャッフルを使いました。`);
    return true;
  }
  if (itemKey === "skip") {
    if (state.turnPhase !== "draw") return false;
    ensureDeckNotEmpty(state);
    if (state.deck.length < 2) return false;
    actor.items.splice(idx, 1);
    const skipped = state.deck.shift();
    state.deck.forEach((c) => { if (c.isJoker) c.targetedPlayerId = null; });
    delete state.lockedCardIds[skipped.id];
    if (skipped.isJoker) {
      state.jokerExists = false;
      pushLog(state, `${actor.name} が一枚飛ばしを使い、ジョーカーを回避しました（ジョーカー消滅）。`);
    } else {
      state.discard.push(skipped);
      pushLog(state, `${actor.name} が一枚飛ばしを使いました。`);
    }
    ensureDeckNotEmpty(state);
    if (opts.avoidDeath) ensureSafeTopCard(state, actor);
    const drawn = state.deck.shift();
    if (!drawn) return true;
    resolveDraw(state, actor, drawn, true);
    if (!checkGameOver(state)) state.turnPhase = "after_draw";
    return true;
  }
  if (itemKey === "safe_peek") {
    const target = state.players.find(
      (p) => p.id === payload.targetId && p.alive && p.id !== actor.id
    );
    if (!target) return false;
    actor.items.splice(idx, 1);
    const safeCards = shuffleArray(
      state.deck.filter((c) => !c.isJoker && c.id !== target.deathCard?.id)
    ).slice(0, 3);
    actor.safePeekInfo = { targetName: target.name, cards: safeCards };
    state.bannerText = `${actor.name} が ${target.name} のセーフ札を透視しました。`;
    pushLog(state, `${actor.name} が ${target.name} のセーフ札を透視しました。`);
    return true;
  }
  if (itemKey === "lock") {
    const pos = Number(payload.position);
    if (!Number.isInteger(pos) || pos < 1 || pos > state.deck.length) return false;
    actor.items.splice(idx, 1);
    state.lockedCardIds[state.deck[pos - 1].id] = true;
    state.bannerText = `${actor.name} が山札の上から ${pos} 枚目を固定しました。`;
    pushLog(state, `${actor.name} が山札の上から ${pos} 枚目を固定しました。`);
    return true;
  }
  if (itemKey === "joker") {
    const pos = Number(payload.position);
    if (!Number.isInteger(pos) || pos < 2 || pos > state.deck.length + 1) return false;
    actor.items.splice(idx, 1);
    const joker = createJokerCard();
    // このまま順に引いた場合にジョーカーを引く人を計算する
    const alive = state.players.filter((p) => p.alive);
    const startIdx = alive.findIndex((p) => p.id === actor.id);
    const firstDrawerOffset = state.turnPhase === "draw" ? 0 : 1;
    if (startIdx !== -1 && alive.length) {
      joker.targetedPlayerId =
        alive[(startIdx + firstDrawerOffset + (pos - 1)) % alive.length].id;
    }
    state.deck.splice(pos - 1, 0, joker);
    state.jokerExists = true;
    actor.peekedCards = [];
    state.bannerText = `【公開】${actor.name} が山札の ${pos} 番目にジョーカーを挿入！`;
    pushLog(state, `【公開】${actor.name} がジョーカーを ${pos} 番目に挿入しました。`);
    return true;
  }
  return false;
}

function advanceTurn(state) {
  const actor = state.players[state.turnIndex];
  if (actor && !state.actedInRound.includes(actor.id)) state.actedInRound.push(actor.id);
  const alive = state.players.filter((p) => p.alive);
  if (alive.length > 1 && alive.every((p) => state.actedInRound.includes(p.id))) {
    alive.forEach((p) => rollItem(state, p));
    state.actedInRound = [];
    pushLog(state, `巡目終了：生存者${alive.length}名にアイテムを配布しました。`);
  }
  const total = state.players.length;
  let next = state.turnIndex;
  for (let i = 0; i < total; i++) {
    next = (next + 1) % total;
    if (state.players[next].alive) {
      state.turnIndex = next;
      state.turnPhase = "draw";
      state.players[next].peekedCards = [];
      state.players[next].safePeekInfo = null;
      return;
    }
  }
}

export function startMatch(state) {
  if (state.players.length < 2) {
    throw new Error("2人以上で開始できます。もう1人参加するか、空き枠をAIで埋めてください。");
  }
  // 開始時に順番をランダムにする
  state.players = shuffleArray(state.players);
  const pool = shuffleArray(createStandardDeck());
  state.players.forEach((p, i) => {
    p.alive = true;
    p.deathCard = pool[i];
    p.items = [];
    p.peekedCards = [];
    p.safePeekInfo = null;
  });
  state.round = 1;
  state.turnIndex = 0;
  state.turnPhase = "draw";
  state.actedInRound = [];
  state.deck = shuffleArray(createStandardDeck());
  state.discard = [];
  state.lockedCardIds = {};
  state.jokerExists = false;
  state.winnerId = null;
  state.phaseScreen = "play";
  state.logs = [];
  state.bannerText = `ゲーム開始！順番は ${state.players.map((p) => p.name).join(" → ")}`;
  pushLog(state, "第1巡目がスタートしました。");
}

// action: { type: "DRAW" | "USE_ITEM" | "END_TURN", itemKey?, payload? }
export function applyAction(state, playerId, action, opts = {}) {
  if (state.phaseScreen !== "play") return false;
  const actor = state.players.find((p) => p.id === playerId);
  if (!actor) return false;
  if (state.players[state.turnIndex]?.id !== actor.id) return false;
  if (!actor.alive && action.type !== "END_TURN") return false;

  if (action.type === "DRAW" && state.turnPhase === "draw" && actor.alive) {
    ensureDeckNotEmpty(state);
    if (opts.avoidDeath) ensureSafeTopCard(state, actor);
    const card = state.deck.shift();
    if (!card) return false;
    resolveDraw(state, actor, card, false);
    if (!checkGameOver(state)) state.turnPhase = "after_draw";
    return true;
  }
  if (action.type === "USE_ITEM" && actor.alive) {
    return applyItem(state, actor, action.itemKey, action.payload || {}, opts);
  }
  if (action.type === "END_TURN" && state.turnPhase === "after_draw") {
    if (!checkGameOver(state)) advanceTurn(state);
    return true;
  }
  return false;
}

// AIの手番なら1ターン分を実行して true を返す
export function aiStep(state) {
  if (state.phaseScreen !== "play") return false;
  const actor = state.players[state.turnIndex];
  if (!actor || !actor.isAI || !actor.alive) return false;

  if (state.turnPhase === "draw") {
    if (state.deck[0]?.isJoker && actor.items.includes("skip")) {
      applyItem(state, actor, "skip", {});
    } else {
      if (actor.items.includes("joker") && state.deck.length >= 2 && Math.random() < 0.35) {
        const pos = Math.min(state.deck.length + 1, Math.floor(Math.random() * 3) + 2);
        applyItem(state, actor, "joker", { position: pos });
      }
      ensureDeckNotEmpty(state);
      const card = state.deck.shift();
      if (card) resolveDraw(state, actor, card, false);
      if (!checkGameOver(state)) state.turnPhase = "after_draw";
    }
  }
  if (state.phaseScreen === "play" && state.turnPhase === "after_draw") {
    const danger = actor.peekedCards.some((c) => c.isJoker || c.id === actor.deathCard?.id);
    if (danger && actor.items.includes("shuffle")) applyItem(state, actor, "shuffle", {});
    if (!checkGameOver(state)) advanceTurn(state);
  }
  return true;
}

export function publicView(state, roomId, hostUid) {
  return {
    roomId,
    hostUid,
    phaseScreen: state.phaseScreen,
    round: state.round,
    turnIndex: state.turnIndex,
    turnPhase: state.turnPhase,
    deckCount: state.deck.length,
    discardCount: state.discard.length,
    lockedCount: Object.keys(state.lockedCardIds).length,
    jokerExists: state.jokerExists,
    winnerId: state.winnerId,
    bannerText: state.bannerText,
    lastDrawn: state.lastDrawn || null,
    logs: state.logs,
    players: state.players.map((p) => ({
      id: p.id, name: p.name, isAI: p.isAI, alive: p.alive,
      itemCount: p.items.length, uid: p.clientId,
    })),
    updatedAt: Date.now(),
  };
}

export function privateView(player) {
  return {
    playerId: player.id,
    myDeathCard: player.deathCard,
    myItems: player.items,
    myPeekedCards: player.peekedCards,
    mySafePeekInfo: player.safePeekInfo,
  };
}
