import Anthropic from '@anthropic-ai/sdk';
import { PromptBuilder } from './prompt-builder.js';
import { IntentValidator } from './intent-validator.js';
import { UserContextService } from './user-context.service.js';
import { ConversationHistoryService } from './conversation-history.service.js';
import { UserRepository } from '../domain/users/user.repository.js';
import { PlanRepository } from '../domain/billing/plan.repository.js';
import { getAiDailyLimit } from '../services/ai-quota.service.js';
import { checkCostBudget } from '../services/cost-cap.service.js';
import { getSetting, getSettingNumber, getSettingBool } from '../services/settings.service.js';
import { saveAiFallbackLog } from '../services/expenses.js';
import { logError } from '../services/error-logger.js';
import { limitNotifier } from '../services/limit-notifier.service.js';
import { FewShotService } from './few-shot.service.js';
import type { UserId, UserSettings, ParseResult, AiUsage } from '../types/index.js';
import { requestParams, responseText as textOf } from './model-params.js';
import { estimateCostUsd } from './model-pricing.js';

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

export class IntentExtractor {
  private planRepo: PlanRepository;
  private fewShotService: FewShotService;

  constructor(
    private promptBuilder: PromptBuilder,
    private intentValidator: IntentValidator,
    private userContextService: UserContextService,
    private userRepo?: UserRepository,
    private historyService?: ConversationHistoryService,
    fewShotService?: FewShotService,
  ) {
    this.planRepo = new PlanRepository();
    this.fewShotService = fewShotService ?? new FewShotService();
  }

  /**
   * Attempt LLM-based intent extraction.
   * Returns ParseResult on success, null on any failure (triggers regex fallback).
   */
  async extract(
    text: string,
    preprocessed: string,
    userId: UserId,
    settings: UserSettings,
  ): Promise<ParseResult | null> {
    try {
      // Check kill switch
      const enabled = await getSettingBool('AI_INTENT_ENABLED');
      if (enabled === false) return null;

      // Check daily rate limit (plan-based, fallback to user setting)
      const claudeLimit = await this.getAiDailyLimit(userId, settings);
      const repo = this.userRepo ?? new UserRepository();
      const dailyCount = await repo.getDailyClaudeCount(userId);
      if (dailyCount >= claudeLimit) {
        // Phase 1 — soft-block transparente. Notify once per day; the
        // pipeline still falls through to regex.
        const planName = await this.getPlanNameForLog(userId);
        void limitNotifier.maybeNotifyHit({
          userId: Number(userId),
          used: dailyCount,
          limit: claudeLimit,
          planName,
        });
        return null;
      }

      // Tope en dólares: sin IA → el pipeline cae al regex. Loguea [COST_CAP].
      const budget = await checkCostBudget(Number(userId), 'ai', { notifyUser: true });
      if (!budget.ok) return null;

      // Load user context, conversation history, and few-shot examples in parallel
      const historyMaxChars = (await getSettingNumber('CONVERSATION_HISTORY_MAX_CHARS')) ?? 4000;
      const [userContext, historyTurns, fewShotExamples] = await Promise.allSettled([
        this.userContextService.loadContext(userId),
        this.historyService ? this.historyService.getRecentTurns(userId, historyMaxChars) : Promise.resolve([]),
        this.fewShotService.getExamples(5),
      ]).then(results => [
        results[0].status === 'fulfilled' ? results[0].value : null,
        results[1].status === 'fulfilled' ? results[1].value : [],
        results[2].status === 'fulfilled' ? results[2].value : [],
      ] as const);

      // Build dynamic prompt
      const systemPrompt = await this.promptBuilder.build(userContext);

      // Load model settings
      const [model, maxTokens, timeoutMs] = await Promise.all([
        getSetting('AI_INTENT_MODEL'),
        getSettingNumber('AI_INTENT_MAX_TOKENS'),
        getSettingNumber('AI_INTENT_TIMEOUT_MS'),
      ]);

      const resolvedModel = model || 'claude-haiku-4-5-20251001';
      const resolvedMaxTokens = maxTokens || 300;
      const resolvedTimeout = timeoutMs || 5000;

      // Build multi-turn messages array (few-shot + history + current message)
      // NOTE: History turns contain natural-language bot responses, which can
      // confuse the model into responding conversationally instead of with JSON.
      // We use assistant prefill '{"intent":"' to force structured JSON output.
      const fewShotPairs = this.fewShotService.formatAsMessages(fewShotExamples);
      const messages: Anthropic.MessageParam[] = [
        ...fewShotPairs,
        ...historyTurns.map(t => ({ role: t.role as 'user' | 'assistant', content: t.content })),
        { role: 'user', content: text },
        { role: 'assistant', content: '{"intent":"' },
      ];

      // Call Claude with timeout
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), resolvedTimeout);

      let response: Anthropic.Message;
      try {
        response = await anthropic.messages.create(
          {
            model: resolvedModel,
            ...requestParams(resolvedModel, resolvedMaxTokens, { temperature: 0 }),
            system: systemPrompt,
            messages,
          },
          { signal: controller.signal },
        );
      } finally {
        clearTimeout(timer);
      }

      // Track usage
      const usage: AiUsage = {
        input_tokens: response.usage.input_tokens,
        output_tokens: response.usage.output_tokens,
      };

      await repo.saveAiUsage(userId, { ...usage, model: resolvedModel });
      saveAiFallbackLog(userId, text, { type: 'ai_intent' }, usage, estimateCostUsd(resolvedModel, usage)).catch(() => {});

      // Phase 1 — fire the 80% warning when this call crosses the threshold.
      const newCount = dailyCount + 1;
      const warningThreshold = Math.floor(claudeLimit * 0.8);
      if (warningThreshold > 0 && newCount >= warningThreshold && newCount < claudeLimit) {
        const planName = await this.getPlanNameForLog(userId);
        void limitNotifier.maybeNotifyWarning({
          userId: Number(userId),
          used: newCount,
          limit: claudeLimit,
          planName,
        });
      }

      const responseText = textOf(response);
      console.log(
        `AI_INTENT (${dailyCount + 1}/${claudeLimit}):`,
        ('{"intent":"' + responseText).slice(0, 300),
        `TOKENS: ${usage.input_tokens}in/${usage.output_tokens}out`,
      );

      // Validate and map response — prepend the assistant prefill to reconstruct full JSON
      const PREFILL = '{"intent":"';
      const rawText = textOf(response);
      const fullJson = PREFILL + rawText;
      const result = this.intentValidator.validate(fullJson, text);

      return result;
    } catch (err) {
      // Any error → return null to trigger regex fallback
      const isTimeout = err instanceof Error && err.name === 'AbortError';
      if (!isTimeout) {
        logError('ai_intent', 'EXTRACTION_ERROR', err instanceof Error ? err : new Error(String(err)), {
          context: { action: 'extract', userId },
        });
      }
      console.log('AI_INTENT: fallback to regex —', isTimeout ? 'timeout' : (err instanceof Error ? err.message : String(err)));
      return null;
    }
  }

  /**
   * Get AI daily limit: plan-based first, fallback to user setting.
   */
  private async getAiDailyLimit(userId: UserId, settings: UserSettings): Promise<number> {
    // Fuente única de la regla: ai-quota.service.ts (bot + dashboard).
    return getAiDailyLimit(userId, settings);
  }

  /**
   * Best-effort plan-name resolution used only for log/notification context.
   */
  private async getPlanNameForLog(userId: UserId): Promise<string | null> {
    try {
      const plan = await this.planRepo.getUserPlan(userId);
      return plan?.name ?? null;
    } catch {
      return null;
    }
  }
}
