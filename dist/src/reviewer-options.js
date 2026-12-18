export const daybreakSelector = "openai-codex/gpt-6-sol";
export function retiredDaybreakAlias(model) {
    return /^(?:openai-codex\/)?gpt-daybreak-(?:blue|red)-latest$/i.test(model ?? "");
}
export function daybreakModel(models) {
    return models.find(model => model.id === daybreakSelector)?.id;
}
//# sourceMappingURL=reviewer-options.js.map