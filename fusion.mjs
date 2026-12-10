export const FUSION_EVENTS = [
    "session.fusion_resolved",
    "session.fusion_route_failed",
    "session.fusion_completed",
    "session.fusion_single_ended",
    "assistant.fusion_phase_started",
    "assistant.fusion_phase_completed",
    "assistant.fusion_phase_failed",
];

const routingEvents = new Set(FUSION_EVENTS);
const stopEvents = new Set(["user.message", "assistant.idle", "session.idle", "abort", "session.shutdown"]);
const token = (value) => typeof value === "string" && /^[a-z0-9][a-z0-9_.:/-]{0,159}$/i.test(value) ? value : undefined;
const measurement = (value) => Number.isFinite(value) && value >= 0 ? value : undefined;

function plannedModels(data) {
    const models = [];
    const add = (role, model, effort) => {
        if (token(model)) models.push({ role, model, effort: token(effort) });
    };
    add("Primary", data.primaryModel, data.primaryReasoningEffort);
    if (Array.isArray(data.critics) && data.critics.length) {
        for (const critic of data.critics) add("Critic", critic?.model, critic?.reasoningEffort);
    } else {
        add(data.pattern === "critique" ? "Critic" : "Secondary", data.secondaryModel);
    }
    add("Judge", data.judgeModel);
    add("Repair", data.repairModel);
    add("Fallback", data.fallbackModel);
    add("Follow-up", data.followUpModel);
    return models;
}

export function createFusionTracker() {
    // Routes are resolved just before their user message, so that message must not end them.
    const routes = new Map(), active = new Set(), seen = new Set(), awaitingTurn = new Set();
    let selection = { mode: "unavailable" };
    let revision = 0, cached;

    function changed() {
        revision++;
        cached = undefined;
        return true;
    }

    return {
        get revision() { return revision; },
        resumeLatest() {
            let latest;
            for (const record of routes.values()) {
                const time = record.plan?.time ?? record.routingFailure?.time ?? record.firstSeen ?? 0;
                if (!latest || time >= latest.time) latest = { record, time };
            }
            if (!latest || latest.record.result || active.has(latest.record.id)) return false;
            active.add(latest.record.id);
            return changed();
        },
        setSelection(current) {
            const fusionTier = token(current?.fusionTier);
            const selected = current?.modelId;
            const mode = /^(?:hydrafusion(?:-max)?|fusion)$/i.test(selected ?? "") || (selected === "auto" && fusionTier)
                ? "fusion" : selected === "auto" ? "auto" : selected ? "other" : "unavailable";
            const next = { mode, fusionTier, autoTier: token(current?.autoTier) };
            if (Object.keys(next).every((key) => next[key] === selection[key])) return false;
            selection = next;
            return changed();
        },
        observe(event, replaying = false) {
            const { type, id } = event;
            const data = event.data ?? {};
            if (event.agentId || event.checkpoint || (!routingEvents.has(type) && !stopEvents.has(type))) return false;
            if (type === "user.message" && data.delivery === "steering") return false;
            if (id) {
                if (seen.has(id)) return false;
                seen.add(id);
                if (seen.size > 2048) seen.delete(seen.values().next().value);
            }
            if (stopEvents.has(type)) {
                const kept = type === "user.message" ? [...active].filter((key) => awaitingTurn.has(key)) : [];
                awaitingTurn.clear();
                if (active.size === kept.length) return false;
                active.clear();
                for (const key of kept) active.add(key);
                return changed();
            }

            const fusionId = token(data.fusionId);
            const key = fusionId ? `route:${fusionId}` : type === "session.fusion_route_failed" && token(data.attemptId) ? `attempt:${data.attemptId}` : null;
            if (!key) return false;
            const phaseId = token(data.phaseId);
            if (type.startsWith("assistant.") && !phaseId) return false;
            const started = type === "assistant.fusion_phase_started";
            const previous = routes.get(key)?.phases.get(phaseId);
            if (started && (replaying || (previous && previous.status !== "started"))) return false;
            const time = measurement(Date.parse(event.timestamp));
            const record = routes.get(key) || { id: key, firstSeen: time, phases: new Map() };
            routes.set(key, record);
            if (time !== undefined && (record.firstSeen === undefined || time < record.firstSeen)) record.firstSeen = time;

            switch (type) {
                case "session.fusion_resolved":
                    record.plan = {
                        time,
                        pattern: token(data.pattern),
                        policy: token(data.policy),
                        source: token(data.routeSource),
                        matchedRule: token(data.ruleId),
                        selectedRule: token(data.selectedRuleId),
                        latencyMs: measurement(data.routingLatencyMs),
                        models: plannedModels(data),
                        userFollowUp: token(data.followUp?.userTurn),
                        compactionFollowUp: token(data.followUp?.compactionTurn),
                    };
                    if (!replaying && !record.result) {
                        active.add(key);
                        awaitingTurn.add(key);
                    }
                    break;
                case "session.fusion_route_failed":
                    record.routingFailure = {
                        time,
                        policy: token(data.policy),
                        reason: token(data.reason),
                        fallbackModel: token(data.fallbackModel),
                        latencyMs: measurement(data.routingLatencyMs),
                    };
                    if (fusionId && !replaying && !record.result) {
                        active.add(key);
                        awaitingTurn.add(key);
                    }
                    break;
                case "session.fusion_completed":
                case "session.fusion_single_ended":
                    // Prefer the aggregate event when both terminal formats are present.
                    if (!record.result || type === "session.fusion_completed") {
                        record.result = {
                            pattern: token(data.pattern) ?? (type === "session.fusion_single_ended" ? "single" : undefined),
                            outcome: token(data.outcome),
                            reason: token(data.failureReason ?? data.degradedReason),
                            finalModel: token(data.finalSourceModel),
                            finalPhaseId: token(data.finalSourcePhaseId),
                            durationMs: measurement(data.durationMs),
                            awaitingBackgroundWork: data.awaitingBackgroundWork === true,
                        };
                    }
                    active.delete(key);
                    awaitingTurn.delete(key);
                    break;
                default: {
                    record.phasePattern ??= token(data.pattern);
                    record.phases.set(phaseId, {
                        id: phaseId,
                        kind: token(data.phaseKind) ?? previous?.kind,
                        role: token(data.role) ?? previous?.role,
                        model: token(data.model) ?? previous?.model,
                        effort: token(data.reasoningEffort) ?? previous?.effort,
                        status: started ? "started" : token(data.status) ?? (type.endsWith("_failed") ? "failed" : "completed"),
                        reason: token(data.reason),
                        durationMs: measurement(data.durationMs),
                        firstSeen: previous?.firstSeen ?? time,
                    });
                    if (started && !record.result) active.add(key);
                    break;
                }
            }
            return changed();
        },
        snapshot() {
            if (cached) return cached;
            const patterns = new Map();
            const byTime = (a, b) => (a ?? 0) - (b ?? 0);
            const history = [...routes.values()].map(({ id, plan, routingFailure, result, phases, firstSeen, phasePattern }) => {
                const pattern = result?.pattern ?? plan?.pattern ?? phasePattern;
                const group = pattern ?? (routingFailure ? "Routing failed" : "Pattern not recorded");
                patterns.set(group, (patterns.get(group) ?? 0) + 1);
                return {
                    id, plan, routingFailure, result, pattern,
                    time: plan?.time ?? routingFailure?.time ?? firstSeen,
                    active: active.has(id),
                    phases: [...phases.values()].sort((a, b) => byTime(a.firstSeen, b.firstSeen)),
                };
            }).sort((a, b) => byTime(b.time, a.time));
            cached = { revision, selection, patterns: [...patterns], history };
            return cached;
        },
    };
}
