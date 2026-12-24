const levels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const aliases = new Map([['off', 'none'], ['on', 'high'], ['default', 'auto']]);

export function requestedEffort(body) {
  const nativeToggle = body.thinking?.type === 'disabled' ? false
    : ['enabled', 'adaptive'].includes(body.thinking?.type) ? true : undefined;
  const toggle = body.reasoning?.enabled ?? nativeToggle ?? body.chat_template_kwargs?.enable_thinking;
  const raw = body.reasoning_effort ?? body.reasoning?.effort ??
    (typeof toggle === 'boolean' ? (toggle ? 'high' : 'none') : body._thinking);
  if (raw == null) return null;
  const value = aliases.get(raw) ?? raw;
  return value === 'auto' || levels.includes(value) ? value : null;
}

export function reasoningFor(body, model) {
  const requested = requestedEffort(body);
  if (!requested) return null;
  if (requested === 'auto') return { requested, applied: 'auto', rank: 0 };
  const policy = model.reasoning;
  if (policy?.mode === 'toggle') {
    return { requested, applied: requested === 'none' ? 'none' : 'on', rank: Number(requested !== 'none') };
  }
  if (policy?.mode !== 'effort') {
    return { requested, applied: 'unverified', rank: 2 };
  }
  const available = policy.levels;
  if (available.includes(requested)) return { requested, applied: requested, rank: 0 };
  if (requested === 'none') return { requested, applied: 'provider-default', rank: 2 };
  const wanted = levels.indexOf(requested);
  const supported = available.filter((level) => level !== 'none');
  const nearest = supported.reduce((best, level) => {
    const distance = Math.abs(levels.indexOf(level) - wanted);
    const bestDistance = best ? Math.abs(levels.indexOf(best) - wanted) : Infinity;
    return distance <= bestDistance ? level : best;
  }, null);
  return { requested, applied: nearest || 'provider-default', rank: nearest ? 1 : 2 };
}

export function applyReasoning(body, model, provider, selection) {
  const legacy = body._thinking;
  delete body._thinking;
  if (!selection) return;
  const { requested, applied } = selection;
  const explicit = body.reasoning_effort != null;
  if (!model.reasoning && !explicit && !legacy) return;

  delete body.reasoning_effort;
  delete body.reasoning;
  delete body.thinking;
  if (body.chat_template_kwargs && Object.hasOwn(body.chat_template_kwargs, 'enable_thinking')) {
    const { enable_thinking, ...rest } = body.chat_template_kwargs;
    if (Object.keys(rest).length) body.chat_template_kwargs = rest;
    else delete body.chat_template_kwargs;
  }
  if (requested === 'auto' || applied === 'provider-default') return;

  if (model.reasoning?.mode === 'toggle' || (!model.reasoning && legacy && !explicit && provider.thinkingMode !== 'reasoning_effort')) {
    body.chat_template_kwargs = { ...body.chat_template_kwargs, enable_thinking: requested !== 'none' };
  } else {
    body.reasoning_effort = applied === 'unverified' ? requested : applied;
  }
}

export function normalizeReasoningOutput(data) {
  if (!Array.isArray(data.choices)) return data;
  for (const choice of data.choices) {
    const message = choice?.delta || choice?.message;
    if (message && typeof message.reasoning === 'string' && message.reasoning_content == null) {
      message.reasoning_content = message.reasoning;
    }
  }
  return data;
}
