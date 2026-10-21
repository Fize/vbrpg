<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { useRoute } from "vue-router";
import { ArrowLeft, Refresh } from "@element-plus/icons-vue";
import { api, apiRequestId, type MatchSeat } from "../services/api";
import { uiErrorMessage } from "../services/messages";
import { live, type LiveStatus } from "../services/live";
import {
  carriesContent,
  describePayload,
  isOpen,
  statusLabel,
  statusTag,
  wordText,
} from "../services/match-labels";
import { sessionState } from "../stores/session";
import { portraitFor, werewolfBackdrop } from "../assets/werewolf";
import ActionDock from "../components/match/ActionDock.vue";
import MatchLog from "../components/match/MatchLog.vue";
import PhaseCard from "../components/match/PhaseCard.vue";
import SeatRing from "../components/match/SeatRing.vue";

type Detail = Awaited<ReturnType<typeof api.readMatch>>;

const route = useRoute();
const instanceId = computed(() => String(route.params["instanceId"] ?? ""));

const detail = ref<Detail | null>(null);
const loading = ref(false);
const loadError = ref<string | null>(null);
const loadRequestId = ref<string | null>(null);

const actingOn = ref<string | null>(null);
const actionError = ref<string | null>(null);
const actionRequestId = ref<string | null>(null);
const dock = ref<InstanceType<typeof ActionDock> | null>(null);

const myUserId = computed(() => sessionState.user?.id ?? null);
const mySeat = computed(
  () => detail.value?.seats.find((seat) => seat.actorUserId === myUserId.value) ?? null,
);
const open = computed(() => detail.value !== null && isOpen(detail.value.summary.status));
const catalogue = computed(
  () => new Map((detail.value?.actions ?? []).map((action) => [action.name, action])),
);
const available = computed(() =>
  (detail.value?.view.availableActions ?? []).map((action) => ({
    actionId: action.actionId,
    spec: catalogue.value.get(action.actionId) ?? null,
  })),
);
const waitingParticipantIds = computed(() => detail.value?.waiting?.participantIds ?? []);
const waitingSeats = computed(() => waitingParticipantIds.value.map((id) => seatName(id)));
/** A hidden turn reaches a seat as a step name with nobody named: it is not this seat's step. */
const waitingText = computed(() =>
  waitingSeats.value.length > 0
    ? `等 ${waitingSeats.value.join("、")}`
    : detail.value?.waiting?.stepId
      ? "这一步不需要你出手"
      : "不在等待输入",
);
const publicEntries = computed(
  () => Object.entries(detail.value?.view.publicState ?? {}) as Array<[string, unknown]>,
);
const privateEntries = computed(() =>
  Object.entries(detail.value?.view.privateState ?? {}).map(([key, value]) => ({
    key: privateKey(key),
    value,
  })),
);
/**
 * A game that deals identities puts this seat's role in its private state. The role is drawn as a
 * card with its own art, and the art follows the role: only the seat holding it ever sees either.
 */
const myRole = computed(() => detail.value?.view.roleId ?? null);
const myRoleLabel = computed(() =>
  myRole.value === null ? "" : wordText(myRole.value, detail.value?.game.words ?? {}, seatName),
);
const myPortrait = computed(() => {
  const seatNumber = Number((mySeat.value?.key ?? "").replace(/\D/g, ""));
  return myRole.value === null
    ? null
    : portraitFor(myRole.value, Number.isNaN(seatNumber) ? 1 : seatNumber);
});
const tableArt = computed(() =>
  detail.value?.summary.gameId === "werewolf" ? werewolfBackdrop : null,
);
/**
 * A seat holding exactly one secret is holding its identity for the match — the word it has to
 * describe. That one leads the column; anything else is a footnote.
 */
const primarySecret = computed(() =>
  privateEntries.value.length === 1 ? (privateEntries.value[0] ?? null) : null,
);
const otherPrivateEntries = computed(() =>
  primarySecret.value === null ? privateEntries.value : privateEntries.value.slice(1),
);
const myPersona = computed(() => mySeat.value?.persona ?? null);

/**
 * The open takeover question, if one is being asked. A refusal ends the match, so the answer is a
 * deliberate click: the seat is named, the remaining seconds are shown, and nothing happens by time.
 */
const takeover = computed(() => detail.value?.takeover ?? null);
const nowMs = ref(Date.now());
const takeoverSeconds = computed(() => {
  const deadline = takeover.value === null ? 0 : Date.parse(takeover.value.deadlineAt);
  return Number.isNaN(deadline) ? 0 : Math.max(0, Math.ceil((deadline - nowMs.value) / 1_000));
});
const deciding = ref(false);
const takeoverError = ref<string | null>(null);

async function decide(decision: "accept" | "reject"): Promise<void> {
  const current = takeover.value;
  if (current === null || deciding.value) return;
  deciding.value = true;
  takeoverError.value = null;
  try {
    await api.decideTakeover(instanceId.value, current.requestId, decision);
    await load();
  } catch (error) {
    takeoverError.value = uiErrorMessage(error);
  } finally {
    deciding.value = false;
  }
}

/** One line per seat: a persona the reader may see, never including MBTI for someone else. */
function personaLine(persona: MatchSeat["persona"]): string {
  if (persona === null) return "";
  return [persona.mbti, persona.gender, persona.profession, persona.personality, persona.style]
    .filter((part): part is string => part !== undefined && part !== "")
    .join(" · ");
}

const aliveCount = computed(
  () => (detail.value?.seats ?? []).filter((seat) => seat.status === "active").length,
);
/** Each seat's most recent line in the shared transcript, which is what the table hears. */
const bubbles = computed(() => {
  const map: Record<string, string> = {};
  for (const row of detail.value?.record ?? []) {
    if (row.participantId === null) continue;
    const action = catalogue.value.get(row.type);
    if (action === undefined || (action.audience ?? "room") !== "room") continue;
    // A pass carries no words: it must not push aside what the seat already said.
    if (!carriesContent(action, row.payload)) continue;
    map[row.participantId] = describePayload({
      payload: row.payload,
      action,
      words: detail.value?.game.words ?? {},
      seatName,
    });
  }
  return map;
});

function seatName(participantId: string | null): string {
  if (participantId === null) return "平台";
  return (
    detail.value?.seats.find((seat) => seat.participantId === participantId)?.key ?? participantId
  );
}

/** Private keys are addressed as `name:<participantId>`; the name is what a reader needs. */
function privateKey(key: string): string {
  const id = mySeat.value?.participantId;
  const name =
    id !== undefined && key.endsWith(`:${id}`) ? key.slice(0, key.length - id.length - 1) : key;
  return detail.value?.game.words[name] ?? name;
}

function actorLabel(userId: string | null): string {
  return userId !== null && userId === myUserId.value ? "我" : "";
}

function valueText(value: unknown): string {
  return wordText(value, detail.value?.game.words ?? {}, seatName);
}

async function load(): Promise<void> {
  loading.value = true;
  loadError.value = null;
  loadRequestId.value = null;
  try {
    detail.value = await api.readMatch(instanceId.value);
  } catch (error) {
    loadError.value = uiErrorMessage(error);
    loadRequestId.value = apiRequestId(error);
  } finally {
    loading.value = false;
  }
}

onMounted(load);

/**
 * Other seats move on their own — an AI answers in seconds, a person in another tab — so the match
 * arrives on the live socket: a snapshot when the page subscribes, then only the rows that are new.
 * The initial HTTP read stays, so the page paints before the socket is even open.
 */
const liveStatus = ref<LiveStatus>("closed");
const liveListener = (next: Detail): void => {
  detail.value = next;
};
let unsubscribe: (() => void) | null = null;

onMounted(() => {
  unsubscribe = live.subscribeMatch(instanceId.value, liveListener);
  live.onStatus((status) => {
    liveStatus.value = status;
  });
});
onUnmounted(() => {
  unsubscribe?.();
  unsubscribe = null;
});
watch(instanceId, (id) => {
  unsubscribe?.();
  detail.value = null;
  void load();
  unsubscribe = live.subscribeMatch(id, liveListener);
});

/** The countdown is local: the server owns the deadline, the page only says how long is left. */
let countdown: ReturnType<typeof setInterval> | null = null;
onMounted(() => {
  countdown = setInterval(() => {
    nowMs.value = Date.now();
  }, 1_000);
});
onUnmounted(() => {
  if (countdown !== null) clearInterval(countdown);
  countdown = null;
});

async function submit(payload: {
  actionId: string;
  values: Record<string, string>;
}): Promise<void> {
  const seat = mySeat.value;
  if (!seat) return;

  actionError.value = null;
  actionRequestId.value = null;
  actingOn.value = payload.actionId;
  try {
    // The payload is exactly what the game declared; the seat travels in `participantKey`.
    await api.submitMatchEvent(
      instanceId.value,
      { type: payload.actionId, participantKey: seat.key, payload: payload.values },
      crypto.randomUUID(),
    );
    dock.value?.reset(payload.actionId);
    await load();
  } catch (error) {
    actionError.value = uiErrorMessage(error);
    actionRequestId.value = apiRequestId(error);
  } finally {
    actingOn.value = null;
  }
}
</script>

<template>
  <section class="room">
    <header class="topbar">
      <el-button text :icon="ArrowLeft" @click="$router.push({ name: 'lobby' })">大厅</el-button>
      <span class="room-id mono" :title="instanceId">{{ instanceId.slice(0, 8) }}</span>
      <el-tag v-if="detail" :type="statusTag(detail.summary.status)" effect="plain" size="small">
        {{ statusLabel(detail.summary.status) }}
      </el-tag>
      <el-tag v-if="detail && mySeat" type="primary" effect="plain" size="small">
        我的席位 {{ mySeat.key }}
      </el-tag>
      <el-tag v-else-if="detail" type="info" effect="plain" size="small">观战中</el-tag>
      <el-tag
        v-if="liveStatus !== 'open'"
        class="spacer"
        type="warning"
        effect="plain"
        size="small"
      >
        实时连接断开，正在重连
      </el-tag>
      <span v-else class="spacer" />
      <el-button text :icon="Refresh" :loading="loading" @click="load">刷新</el-button>
    </header>

    <el-alert
      v-if="loadError"
      class="stack-sm"
      data-testid="match-error"
      type="error"
      :title="loadError"
      :closable="false"
      show-icon
    />
    <p v-if="loadRequestId" class="meta">请求编号 {{ loadRequestId }}</p>

    <el-alert
      v-if="takeover && takeover.status === 'pending'"
      class="stack-sm"
      data-testid="takeover"
      type="warning"
      :closable="false"
      show-icon
    >
      <template #title>
        {{
          takeover.seatKey === null ? "这张桌子已经没有真人" : `${takeover.seatKey} 一直没有动作`
        }}，是否交给 AI 接管？
      </template>
      <p class="meta" data-testid="takeover-deadline">
        {{ takeoverSeconds }} 秒内无人应答就结束这局；任何人拒绝，对局立刻结束。
      </p>
      <div v-if="takeover.canDecide">
        <el-button
          type="primary"
          size="small"
          :loading="deciding"
          data-testid="takeover-accept"
          @click="decide('accept')"
          >同意托管</el-button
        >
        <el-button
          size="small"
          :disabled="deciding"
          data-testid="takeover-reject"
          @click="decide('reject')"
          >拒绝并结束</el-button
        >
      </div>
      <p v-else class="meta">只有这一局的玩家能表态。</p>
      <p v-if="takeoverError" class="meta" data-testid="takeover-error">{{ takeoverError }}</p>
    </el-alert>

    <div v-if="detail" class="layout">
      <aside class="column col-left">
        <PhaseCard
          :summary="detail.summary"
          :waiting-step-id="detail.waiting?.stepId ?? null"
          :waiting-seats="waitingSeats"
          :allowed-actions="detail.waiting?.actions ?? []"
          :public-entries="publicEntries"
          :seat-name="seatName"
          :game="detail.game"
          :actions="detail.actions"
        />

        <section v-if="myRole" class="panel role-card" data-testid="my-role">
          <img v-if="myPortrait" class="role-art" :src="myPortrait" :alt="myRoleLabel" />
          <div class="role-body">
            <span class="panel-title">我的身份</span>
            <p class="role-name">{{ myRoleLabel }}</p>
          </div>
        </section>

        <section v-if="primarySecret" class="panel secret" data-testid="my-secret">
          <header class="panel-head">
            <span class="panel-title">{{ primarySecret.key }}</span>
          </header>
          <p class="secret-value">{{ valueText(primarySecret.value) }}</p>
        </section>

        <section v-if="mySeat" class="panel" data-testid="my-seat">
          <header class="panel-head">
            <span class="panel-title">我的席位</span>
            <span class="mono seat-key">{{ mySeat.key }}</span>
          </header>
          <el-collapse v-if="detail.briefing" class="rules">
            <el-collapse-item title="这一局的规则" name="rules">
              <p class="briefing">{{ detail.briefing }}</p>
            </el-collapse-item>
          </el-collapse>
        </section>

        <section v-if="otherPrivateEntries.length > 0" class="panel">
          <el-descriptions :column="1" border size="small">
            <el-descriptions-item
              v-for="entry in otherPrivateEntries"
              :key="entry.key"
              :label="entry.key"
            >
              {{ valueText(entry.value) }}
            </el-descriptions-item>
          </el-descriptions>
        </section>

        <section v-if="myPersona" class="panel" data-testid="my-persona">
          <header class="panel-head">
            <span class="panel-title">我的人物卡</span>
          </header>
          <dl class="persona">
            <div>
              <dt>人格类型</dt>
              <dd class="mono">{{ myPersona.mbti }}</dd>
            </div>
            <div>
              <dt>性别</dt>
              <dd>{{ myPersona.gender }}</dd>
            </div>
            <div>
              <dt>职业</dt>
              <dd>{{ myPersona.profession }}</dd>
            </div>
            <div>
              <dt>性格</dt>
              <dd>{{ myPersona.personality }}</dd>
            </div>
            <div>
              <dt>说话风格</dt>
              <dd>{{ myPersona.style }}</dd>
            </div>
          </dl>
        </section>

        <ActionDock
          ref="dock"
          :available="available"
          :seats="detail.seats"
          :seated="mySeat !== null"
          :open="open"
          :busy-action-id="actingOn"
          :error="actionError"
          :request-id="actionRequestId"
          :status-text="statusLabel(detail.summary.status)"
          @submit="submit"
        />
      </aside>

      <main
        class="column col-center"
        :class="{ 'has-art': tableArt !== null }"
        :style="tableArt ? { backgroundImage: `url(${tableArt})` } : undefined"
      >
        <SeatRing
          :seats="detail.seats"
          :my-seat-key="mySeat?.key ?? null"
          :waiting-participant-ids="waitingParticipantIds"
          :bubbles="bubbles"
          :actor-label="actorLabel"
          :persona-line="personaLine"
        >
          <template #center>
            <span class="center-status">{{ statusLabel(detail.summary.status) }}</span>
            <span class="center-alive">
              <strong>{{ aliveCount }}</strong>
              <em>席在场</em>
            </span>
            <span class="center-waiting">{{ waitingText }}</span>
          </template>
        </SeatRing>
      </main>

      <aside class="column col-right">
        <MatchLog
          :record="detail.record"
          :actions="detail.actions"
          :game="detail.game"
          :seat-name="seatName"
          :loading="loading"
          @refresh="load"
        />
      </aside>
    </div>

    <el-skeleton v-else :rows="6" animated />
  </section>
</template>

<style scoped>
.room {
  display: flex;
  flex-direction: column;
  gap: var(--space-sm);
  height: 100%;
}

.topbar {
  display: flex;
  align-items: center;
  gap: var(--space-xs);
  padding-bottom: var(--space-2xs);
  border-bottom: 1px solid var(--border-soft);
}

.spacer {
  margin-left: auto;
}

.room-id {
  font-size: var(--text-xs);
  color: var(--meta);
}

.layout {
  display: grid;
  grid-template-columns: 320px minmax(0, 1fr) 360px;
  align-items: start;
  gap: var(--space-md);
  flex: 1;
  min-height: 0;
}

.column {
  display: flex;
  flex-direction: column;
  gap: var(--space-md);
  min-width: 0;
}

.col-center {
  align-items: center;
  justify-content: center;
  padding: var(--space-md) 0;
}

.col-center.has-art {
  background-position: center;
  background-size: cover;
  border-radius: var(--radius-md);
}

.col-right {
  min-height: 0;
  max-height: calc(100vh - var(--header-height) - 120px);
}

.panel {
  display: flex;
  flex-direction: column;
  gap: var(--space-xs);
  padding: var(--space-md);
  background: var(--surface);
  border: 1px solid var(--border-soft);
  border-radius: var(--radius-md);
}

.panel-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
}

.panel-title {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--fg-2);
}

.seat-key {
  color: var(--accent);
}

/* The match's one secret: the word this seat has to describe. It leads, at display size. */
.secret {
  gap: var(--space-2xs);
  background: var(--surface-raised);
  border-color: var(--border-accent);
}

.secret .panel-title {
  color: var(--accent);
  letter-spacing: 0.08em;
}

.secret-value {
  margin: 0;
  font-size: var(--text-2xl);
  font-weight: 600;
  line-height: var(--leading-tight);
  color: var(--fg);
}

/* The dealt identity: art plus its name, never next to anything the table can read. */
.role-card {
  flex-direction: row;
  align-items: center;
  gap: var(--space-sm);
  background: var(--surface-raised);
  border-color: var(--border-accent);
}

.role-art {
  width: 72px;
  height: 72px;
  object-fit: cover;
  border-radius: var(--radius-sm);
}

.role-body {
  display: flex;
  flex-direction: column;
  gap: var(--space-3xs);
}

.role-name {
  margin: 0;
  font-size: var(--text-xl);
  font-weight: 600;
  color: var(--fg);
}

.rules {
  --el-collapse-border-color: transparent;
  border: none;
}

.rules :deep(.el-collapse-item__header) {
  height: auto;
  padding: var(--space-2xs) 0;
  background: transparent;
  border: none;
  font-size: var(--text-sm);
  color: var(--fg-2);
}

.rules :deep(.el-collapse-item__wrap) {
  background: transparent;
  border: none;
}

.rules :deep(.el-collapse-item__content) {
  padding-bottom: 0;
}

.briefing {
  margin: 0;
  font-family: var(--font-sans);
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
  color: var(--fg-2);
  white-space: pre-wrap;
}

.persona {
  display: flex;
  flex-direction: column;
  gap: var(--space-2xs);
  margin: 0;
  font-size: var(--text-sm);
}

.persona div {
  display: flex;
  gap: var(--space-xs);
}

.persona dt {
  flex: 0 0 72px;
  color: var(--meta);
}

.persona dd {
  margin: 0;
  color: var(--fg-2);
  overflow-wrap: anywhere;
}

.center-status {
  font-size: var(--text-xs);
  color: var(--muted);
}

.center-alive {
  display: flex;
  align-items: baseline;
  gap: var(--space-3xs);
}

.center-alive strong {
  font-size: var(--text-2xl);
  color: var(--accent);
}

.center-alive em {
  font-size: var(--text-xs);
  font-style: normal;
  color: var(--meta);
}

.center-waiting {
  font-size: var(--text-xs);
  color: var(--warn);
}

.hint {
  font-size: var(--text-sm);
  color: var(--muted);
}

.meta {
  font-size: var(--text-xs);
  color: var(--meta);
}

.stack-sm {
  margin-bottom: var(--space-sm);
}

@media (max-width: 1200px) {
  .layout {
    grid-template-columns: minmax(0, 1fr);
  }

  .col-right {
    max-height: none;
  }
}
</style>
