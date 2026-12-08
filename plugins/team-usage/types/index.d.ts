export type ModelUsage = { input: number; output: number; cacheWrite: number; cacheRead: number; messages: number }
export type Bucket = ModelUsage & { models?: Record<string, ModelUsage> }
export type Member = { handle: string; name: string; seen: number; currentModel?: string; email?: string; today: Bucket; week: Bucket; month: Bucket }
export type Team = { you: string; members: Member[]; shared: boolean }
export type View = { team: Team | null; error: string }

declare module 'claude-code' {
  interface PluginState {
    'team-usage': { view: Shaped<View>; open: boolean; period: 'today' | 'week' | 'month' }
  }
}
