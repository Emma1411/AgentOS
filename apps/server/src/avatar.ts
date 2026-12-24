/** Une graine ou le numéro d'un des 59 visages générés par narkis.ai. */
export type Avatar = string | number;

export function isAvatar(value: unknown): value is Avatar {
  if (typeof value === "string") return value.length >= 1 && value.length <= 64 && !/[^\w-]/.test(value);
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 59;
}

export function avatarUrl(avatar: Avatar): string {
  return typeof avatar === "number"
    ? `https://narkis.ai/api/avatar?img=${avatar}&size=128`
    : `https://narkis.ai/api/avatar/128/${encodeURIComponent(avatar)}.jpg`;
}