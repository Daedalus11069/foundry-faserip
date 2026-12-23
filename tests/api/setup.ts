const settings: Record<string, any> = { degradingArmor: "none", vulnerabilityPowers: false, healthCalculationMethod: "faseSum" };
(globalThis as any).game = { settings: { get: (_ns: string, key: string) => settings[key] } };
(globalThis as any).__settings = settings;
const setProperty = (obj: any, path: string, value: any) => {
  const keys = path.split(".");
  let o = obj;
  for (const k of keys.slice(0, -1)) o = o[k] ??= {};
  o[keys[keys.length - 1]] = value;
};
(globalThis as any).foundry = { utils: { deepClone: (v: any) => structuredClone(v), setProperty } };
(globalThis as any).CONFIG = { statusEffects: [] };
export { setProperty };
