// Compares the settings in .github/settings with what GitHub reports. GitHub's answers carry more
// fields than the files (ids, links, defaults), so only the fields a file names are compared. A
// list must match in full, whatever its order: a rule or a bypass actor GitHub has and the file
// lacks is a difference.

// JSON with every object's keys sorted, at every depth, so equal values give equal text.
function sortKey(value) {
  if (Array.isArray(value)) return `[${value.map(sortKey).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${sortKey(value[key])}`);
    return `{${entries.join(',')}}`;
  }
  return String(JSON.stringify(value));
}

function normalised(value) {
  if (Array.isArray(value)) {
    return value.map(normalised).sort((left, right) => sortKey(left).localeCompare(sortKey(right)));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalised(item)]));
  }
  return value;
}

// Where `live` differs from `wanted`, as "path: live → wanted" lines. Lists of objects are matched
// by their `type`, `context` or `actor_id` when they have one, so GitHub's extra fields don't count.
export function differences(wanted, live, path = '') {
  if (Array.isArray(wanted)) {
    if (!Array.isArray(live))
      return [`${path}: ${JSON.stringify(live)} → ${JSON.stringify(wanted)}`];
    const identity = (item) =>
      item && typeof item === 'object'
        ? (item.type ??
          item.context ??
          (item.actor_type ? `${item.actor_type}:${item.actor_id}` : undefined))
        : undefined;
    if (wanted.every((item) => identity(item) !== undefined)) {
      const lines = [];
      const liveByIdentity = new Map(live.map((item) => [identity(item), item]));
      for (const item of wanted) {
        const key = identity(item);
        if (!liveByIdentity.has(key)) lines.push(`${path}[${key}]: missing → added`);
        else lines.push(...differences(item, liveByIdentity.get(key), `${path}[${key}]`));
        liveByIdentity.delete(key);
      }
      for (const key of liveByIdentity.keys()) lines.push(`${path}[${key}]: present → removed`);
      return lines;
    }
    const same = sortKey(normalised(wanted)) === sortKey(normalised(live));
    return same ? [] : [`${path}: ${JSON.stringify(live)} → ${JSON.stringify(wanted)}`];
  }
  if (wanted && typeof wanted === 'object') {
    if (!live || typeof live !== 'object') return [`${path}: ${JSON.stringify(live)} → set`];
    return Object.entries(wanted).flatMap(([key, item]) =>
      differences(item, live[key], path ? `${path}.${key}` : key),
    );
  }
  return wanted === live ? [] : [`${path}: ${JSON.stringify(live)} → ${JSON.stringify(wanted)}`];
}

// What has to change so GitHub's rulesets match the files: by name, create the missing ones, update
// the ones that differ, and delete the repository's own rulesets that no file names. Rulesets an
// organisation or enterprise owns are left alone: a repository can't change them.
export function rulesetPlan(wantedRulesets, liveRulesets) {
  const liveByName = new Map(liveRulesets.map((ruleset) => [ruleset.name, ruleset]));
  const steps = [];
  for (const wanted of wantedRulesets) {
    const live = liveByName.get(wanted.name);
    liveByName.delete(wanted.name);
    if (!live) steps.push({ action: 'create', name: wanted.name, ruleset: wanted });
    else {
      const lines = differences(wanted, live);
      if (lines.length)
        steps.push({ action: 'update', name: wanted.name, id: live.id, ruleset: wanted, lines });
    }
  }
  for (const live of liveByName.values()) {
    if ((live.source_type ?? 'Repository') === 'Repository') {
      steps.push({ action: 'delete', name: live.name, id: live.id });
    }
  }
  return steps;
}
