export function modelIdFor(candidateId, models) {
  const base = String(candidateId).replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 64) || 'model';
  const used = new Set();
  for (const model of models) {
    if (typeof model?.id === 'string') used.add(model.id);
    if (Array.isArray(model?.aliases)) {
      for (const alias of model.aliases) if (typeof alias === 'string') used.add(alias);
    }
  }
  if (!used.has(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const ending = `-${suffix}`;
    const id = `${base.slice(0, 64 - ending.length)}${ending}`;
    if (!used.has(id)) return id;
  }
}

export function familyForCandidate(families, id, provider) {
  let best = -1;
  let winner;
  for (const family of families) {
    if (!family || (family.provider && family.provider !== provider)) continue;
    for (const pattern of family.match ?? []) {
      if (typeof pattern !== 'string') continue;
      let hit = false;
      if (pattern.startsWith('^') || pattern.endsWith('$')) {
        try { hit = new RegExp(pattern).test(id); } catch { hit = false; }
      } else {
        hit = id.startsWith(pattern);
      }
      if (hit && pattern.length > best) {
        best = pattern.length;
        winner = family;
      }
    }
  }
  return winner;
}
