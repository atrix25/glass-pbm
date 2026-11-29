import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { boundedRequest, budgetDay, MAX_OUTPUT_TOKENS, MODEL } from '@/lib/model-budget/policy';
import { budgetedTransport } from '@/lib/model-budget/transport';
import { modelBudget } from '@/lib/model-budget/store';
import { judge } from '@/lib/agents/brain';

const url='https://api.openai.com/v1/responses';
const request = (extra={}) => ({method:'POST',body:JSON.stringify({model:MODEL,input:[{role:'user',content:[{type:'input_text',text:'hello'}]}],...extra})});
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();});
describe('model budget transport',()=>{
  it('uses New York calendar days across midnight and daylight saving',()=>{
    expect(budgetDay(new Date('2026-11-27T04:59:59Z'))).toBe('2026-11-26');
    expect(budgetDay(new Date('2026-11-27T05:00:00Z'))).toBe('2026-11-27');
    expect(budgetDay(new Date('2026-07-02T03:59:59Z'))).toBe('2026-07-01');
    expect(budgetDay(new Date('2026-07-02T04:00:00Z'))).toBe('2026-07-02');
  });
  it('bounds the actual request, overriding output and premium tier settings',()=>{
    const b=boundedRequest(url,request({max_output_tokens:100000,service_tier:'priority'}));
    const body=JSON.parse(b.body);
    expect(body.max_output_tokens).toBe(MAX_OUTPUT_TOKENS);
    expect(body.service_tier).toBe('default');
    expect(body.store).toBe(false);
    expect(b.reservedMicros).toBe((Buffer.byteLength(b.body)+8192)*5+4096*10);
    for(const extra of [{model:'unknown'},{tools:[]},{previous_response_id:'hidden'},{prompt_cache_retention:'24h'},{input:[{role:'user',content:[{type:'input_image',image_url:'x'}]}]},{instructions:'x'.repeat(120001)}]) {
      expect(()=>boundedRequest(url,request(extra))).toThrow();
    }
  });
  it('never sends a network request when the ledger denies or is unavailable',async()=>{
    const network=vi.fn();
    vi.spyOn(modelBudget,'reserve').mockRejectedValue(Error('offline'));
    const t=budgetedTransport('test',modelBudget,network);
    await expect(t.fetch(url,request())).rejects.toThrow();
    expect(network).not.toHaveBeenCalled();
    expect(t.report.reason).toContain('no model call');
  });
  it('retains an uncertain reservation on timeout and prevents automatic retries',async()=>{
    vi.spyOn(modelBudget,'reserve').mockResolvedValue({id:'held'} as Awaited<ReturnType<typeof modelBudget.reserve>>);
    const uncertain=vi.spyOn(modelBudget,'uncertain').mockResolvedValue();
    const network=vi.fn().mockRejectedValue(new DOMException('timeout','AbortError'));
    const t=budgetedTransport('test',modelBudget,network);
    await expect(t.fetch(url,request())).rejects.toThrow('timeout');
    expect(uncertain).toHaveBeenCalledWith('held');
    await expect(t.fetch(url,request())).rejects.toThrow('retries');
    expect(network).toHaveBeenCalledTimes(1);
  });
  it('runs the actual SDK through the gate and accounts usage before schema validation',async()=>{
    vi.stubEnv('OPENAI_API_KEY','test-no-network');
    const reserve=vi.spyOn(modelBudget,'reserve').mockResolvedValue({id:'r'} as Awaited<ReturnType<typeof modelBudget.reserve>>);
    const settle=vi.spyOn(modelBudget,'settle').mockResolvedValue({accountedMicros:600} as Awaited<ReturnType<typeof modelBudget.settle>>);
    const net=vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(JSON.stringify({id:'resp_test',created_at:1,model:MODEL,service_tier:'default',output:[{id:'msg_test',type:'message',role:'assistant',content:[{type:'output_text',text:'{"answer":"yes"}',annotations:[]}]}],usage:{input_tokens:100,output_tokens:10,input_tokens_details:{cached_tokens:0},output_tokens_details:{reasoning_tokens:0}}}),{headers:{'Content-Type':'application/json'}}));
    const result=await judge({agentId:'probe',system:'Test',prompt:'Say yes',schema:z.object({answer:z.string()}),fallback:()=>({answer:'fallback'})});
    expect(result.brain).toBe('model');
    expect(result.value.answer).toBe('yes');
    expect(reserve).toHaveBeenCalledOnce();expect(settle).toHaveBeenCalledWith('r',100,10);
    expect(net).toHaveBeenCalledOnce();
    expect(JSON.parse(String(net.mock.calls[0][1]?.body)).max_output_tokens).toBe(4096);
    expect(result.reservationId).toBe('r');
  });
  it('holds unknown usage rather than treating an incomplete response as free',async()=>{
    vi.spyOn(modelBudget,'reserve').mockResolvedValue({id:'held'} as Awaited<ReturnType<typeof modelBudget.reserve>>);
    vi.spyOn(modelBudget,'settle').mockRejectedValue(Error('Missing usage'));
    const uncertain=vi.spyOn(modelBudget,'uncertain').mockResolvedValue();
    const t=budgetedTransport('test',modelBudget,vi.fn().mockResolvedValue(new Response('{}')));
    await expect(t.fetch(url,request())).rejects.toThrow();
    expect(uncertain).toHaveBeenCalledWith('held');
  });
});
