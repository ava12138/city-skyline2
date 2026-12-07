export interface ImportValidationResult {
  ok: boolean;
  errors: string[];
}

type Obj = Record<string, unknown>;

const isObject = (value: unknown): value is Obj =>
  !!value && typeof value === "object" && !Array.isArray(value);
const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const isCoord = (value: unknown): value is [number, number] =>
  Array.isArray(value) && value.length === 2 && isNumber(value[0]) && isNumber(value[1]);

function add(errors: string[], message: string): void {
  if (errors.length < 12) errors.push(message);
}

function checkId(errors: string[], seen: Set<string>, id: unknown, label: string): string {
  if (typeof id !== "string" || !id.trim()) {
    add(errors, `${label}: 缺少合法 id`);
    return "";
  }
  if (seen.has(id)) add(errors, `${label}: id 重复 ${id}`);
  seen.add(id);
  return id;
}

function checkCoords(errors: string[], value: unknown, label: string, min: number): void {
  if (!Array.isArray(value) || value.length < min) {
    add(errors, `${label}: coords 至少需要 ${min} 个点`);
    return;
  }
  if (!value.every(isCoord)) add(errors, `${label}: coords 必须是 [x,y] 数字对`);
}

function phaseIds(dataset: Obj): Set<number> {
  const phases = Array.isArray(dataset.phases) ? dataset.phases : [];
  return new Set(phases.map((phase) => Number((phase as Obj)?.id)).filter((id) => Number.isFinite(id)));
}

function objectIds(dataset: Obj, key: string): Set<string> {
  const list = Array.isArray(dataset[key]) ? (dataset[key] as Obj[]) : [];
  return new Set(list.map((item) => String(item?.id || "")).filter(Boolean));
}

function featureList(
  value: Obj,
  key: string,
  errors: string[],
  phases: Set<number>,
  subtypeIds: Set<string>,
  collectionLabel: string
): Set<string> {
  const list = value[key];
  if (!Array.isArray(list)) {
    add(errors, `${collectionLabel}: 缺少数组 ${key}`);
    return new Set();
  }
  const seen = new Set<string>();
  for (const raw of list) {
    if (!isObject(raw)) {
      add(errors, `${collectionLabel}: ${key} 中存在非对象项`);
      continue;
    }
    const id = checkId(errors, seen, raw.id, `${collectionLabel}/${key}`);
    const label = `${collectionLabel}/${id || "?"}`;
    if (typeof raw.name !== "string" || !raw.name.trim()) add(errors, `${label}: 缺少 name`);
    if (!Number.isFinite(Number(raw.phase)) || !phases.has(Number(raw.phase))) {
      add(errors, `${label}: phase 不在 phases 中`);
    }
    const type = raw.type;
    if (type !== "point" && type !== "polyline" && type !== "polygon") {
      add(errors, `${label}: 非法 type ${String(type)}`);
    }
    if (type === "point") checkCoords(errors, raw.coords, label, 1);
    else if (type === "polyline") checkCoords(errors, raw.coords, label, 2);
    else if (type === "polygon") checkCoords(errors, raw.coords, label, 3);
    if (typeof raw.subType !== "string" || !subtypeIds.has(raw.subType)) {
      add(errors, `${label}: 未知或缺少 subType ${String(raw.subType)}`);
    }
  }
  return seen;
}

export function validateTrafficImport(value: unknown, current: Record<string, unknown>): ImportValidationResult {
  const errors: string[] = [];
  if (!isObject(value)) return { ok: false, errors: ["交通数据必须是 JSON 对象"] };
  if (!isObject(value.meta)) add(errors, "缺少 meta");
  if (!Array.isArray(value.features)) add(errors, "缺少 features");
  if (!Array.isArray(value.phases) || !value.phases.length) add(errors, "缺少 phases");
  if (!Array.isArray(value.subTypes) || !value.subTypes.length) add(errors, "缺少 subTypes");
  if (!Array.isArray(value.categories)) add(errors, "缺少 categories");
  if (errors.length) return { ok: false, errors };

  const phases = phaseIds(value);
  const subtypes = objectIds(value, "subTypes");
  const featureIds = featureList(value, "features", errors, phases, subtypes, "traffic");

  if (value.shorelines !== undefined) {
    if (!Array.isArray(value.shorelines)) {
      add(errors, "shorelines 必须是数组");
    } else {
      if (value.shorelines.length && !isObject(value.shoreClasses)) {
        add(errors, "有 shorelines 时必须提供 shoreClasses");
      }
      const shoreIds = new Set<string>();
      const shoreClasses = isObject(value.shoreClasses) ? Object.keys(value.shoreClasses) : [];
      for (const raw of value.shorelines as Obj[]) {
        if (!isObject(raw)) {
          add(errors, "shorelines 中存在非对象项");
          continue;
        }
        const id = checkId(errors, shoreIds, raw.id, "traffic/shoreline");
        const label = `traffic/shoreline/${id || "?"}`;
        if (typeof raw.shoreClass !== "string" || !raw.shoreClass) add(errors, `${label}: 缺少 shoreClass`);
        else if (shoreClasses.length && !shoreClasses.includes(raw.shoreClass)) {
          add(errors, `${label}: 未知 shoreClass ${raw.shoreClass}`);
        }
        if (raw.linkedRoadId && !featureIds.has(String(raw.linkedRoadId))) {
          add(errors, `${label}: linkedRoadId 不存在 ${String(raw.linkedRoadId)}`);
        }
        checkCoords(errors, raw.coords, label, 2);
      }
      for (const raw of value.features as Obj[]) {
        if (raw.linkedShoreId && !shoreIds.has(String(raw.linkedShoreId))) {
          add(errors, `traffic/feature/${String(raw.id)}: linkedShoreId 不存在 ${String(raw.linkedShoreId)}`);
        }
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

export function validateZoningImport(value: unknown, current: Record<string, unknown>): ImportValidationResult {
  const errors: string[] = [];
  if (!isObject(value)) return { ok: false, errors: ["区域数据必须是 JSON 对象"] };
  if (!isObject(value.meta)) add(errors, "缺少 meta");
  if (!Array.isArray(value.phases) || !value.phases.length) add(errors, "缺少 phases");
  if (!Array.isArray(value.zoneTypes) || !value.zoneTypes.length) add(errors, "缺少 zoneTypes");
  if (!Array.isArray(value.facilityLayers) || !value.facilityLayers.length) add(errors, "缺少 facilityLayers");
  if (!Array.isArray(value.blocks)) add(errors, "缺少 blocks");
  if (!Array.isArray(value.facilities)) add(errors, "缺少 facilities");
  if (errors.length) return { ok: false, errors };

  const phases = phaseIds(value);
  const zoneIds = objectIds(value, "zoneTypes");
  const layerIds = objectIds(value, "facilityLayers");
  const seenBlocks = new Set<string>();
  for (const raw of value.blocks as Obj[]) {
    if (!isObject(raw)) {
      add(errors, "blocks 中存在非对象项");
      continue;
    }
    const id = checkId(errors, seenBlocks, raw.id, "zoning/block");
    const label = `zoning/block/${id || "?"}`;
    if (typeof raw.name !== "string" || !raw.name.trim()) add(errors, `${label}: 缺少 name`);
    if (typeof raw.zoneType !== "string" || !zoneIds.has(raw.zoneType)) {
      add(errors, `${label}: 未知 zoneType ${String(raw.zoneType)}`);
    }
    if (!Number.isFinite(Number(raw.phase)) || !phases.has(Number(raw.phase))) add(errors, `${label}: phase 非法`);
    checkCoords(errors, raw.coords, label, 3);
  }

  const seenFacilities = new Set<string>();
  for (const raw of value.facilities as Obj[]) {
    if (!isObject(raw)) {
      add(errors, "facilities 中存在非对象项");
      continue;
    }
    const id = checkId(errors, seenFacilities, raw.id, "zoning/facility");
    const label = `zoning/facility/${id || "?"}`;
    if (typeof raw.name !== "string" || !raw.name.trim()) add(errors, `${label}: 缺少 name`);
    if (typeof raw.layer !== "string" || !layerIds.has(raw.layer)) {
      add(errors, `${label}: 未知 facility layer ${String(raw.layer)}`);
    }
    if (!Number.isFinite(Number(raw.phase)) || !phases.has(Number(raw.phase))) add(errors, `${label}: phase 非法`);
    checkCoords(errors, raw.coords, label, 1);
  }
  return { ok: errors.length === 0, errors };
}

export function validateStrategyImport(value: unknown, current: Record<string, unknown>): ImportValidationResult {
  const errors: string[] = [];
  if (!isObject(value)) return { ok: false, errors: ["战略数据必须是 JSON 对象"] };
  if (!isObject(value.meta)) add(errors, "缺少 meta");
  if (!Array.isArray(value.phases) || !value.phases.length) add(errors, "缺少 phases");
  if (!Array.isArray(value.layers) || !value.layers.length) add(errors, "缺少 layers");
  if (!Array.isArray(value.features)) add(errors, "缺少 features");
  if (errors.length) return { ok: false, errors };
  const phases = phaseIds(value);
  const layers = objectIds(value, "layers");
  const seen = new Set<string>();
  for (const raw of value.features as Obj[]) {
    if (!isObject(raw)) {
      add(errors, "features 中存在非对象项");
      continue;
    }
    const id = checkId(errors, seen, raw.id, "strategy/feature");
    const label = `strategy/feature/${id || "?"}`;
    if (typeof raw.name !== "string" || !raw.name.trim()) add(errors, `${label}: 缺少 name`);
    if (raw.layer && !layers.has(String(raw.layer))) add(errors, `${label}: 未知 layer ${String(raw.layer)}`);
    if (!Number.isFinite(Number(raw.phase)) || !phases.has(Number(raw.phase))) add(errors, `${label}: phase 非法`);
    const type = raw.type;
    if (type === "point") checkCoords(errors, raw.coords, label, 1);
    else checkCoords(errors, raw.coords, label, type === "polygon" ? 3 : 2);
  }
  return { ok: errors.length === 0, errors };
}
