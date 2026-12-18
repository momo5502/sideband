import type {HarnessModel} from "./orchestration-protocol.js";

export const daybreakSelector = "openai-codex/gpt-6-sol";
export function retiredDaybreakAlias(model: string | undefined): boolean {
 return /^(?:openai-codex\/)?gpt-daybreak-(?:blue|red)-latest$/i.test(model ?? "");
}
export function daybreakModel(models:HarnessModel[]):string|undefined{
 return models.find(model=>model.id===daybreakSelector)?.id;
}
