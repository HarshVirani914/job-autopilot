// The core's names (stages, states, causes) as the dashboard writes them.

export const stageWords = (stage: string): string => {
  const words = stage.replaceAll("_", " ")
  return words.charAt(0).toUpperCase() + words.slice(1)
}
