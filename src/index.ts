import { defineConfig } from '@dsh-plugin/dsh-loader/config';
import type { CordisContext, HostAPI } from '@dsh-plugin/dsh-loader';

export const name = '@dsh-plugin/dsh-markdown-translation';
export const inject = ['dshLoader'];

/** 配置由 loader 保存，语言和模型继续使用官方翻译及辅助模型的设置。 */
export async function apply(ctx: CordisContext & { dshLoader: HostAPI }): Promise<void> {
  await ctx.dshLoader.config.register(ctx, defineConfig({
    id: 'dsh-markdown-translation',
    packageName: name,
    title: '思考翻译格式增强',
    description: '启用官方思考翻译后生效，按完整短句增量翻译并保护 Markdown。',
    fields: [{
      type: 'boolean', key: 'autoRetry', label: '格式校验失败自动重试一次', default: true,
      description: '可能增加一次翻译调用；再次失败时保留该片段原文。'
    }]
  }));
}
