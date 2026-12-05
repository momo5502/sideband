import type {HarnessModel} from "./orchestration-protocol.js";
export function daybreakModel(models:HarnessModel[]):string|undefined{
 return models.find(model=>model.id==="openai-codex/gpt-daybreak-blue-latest")?.id;
}
