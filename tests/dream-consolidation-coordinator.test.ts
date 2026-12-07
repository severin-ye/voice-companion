import{it,expect,vi,afterEach}from'vitest';
import{DreamCoordinator}from'../server/dream.js';
const cleanup:Array<()=>void>=[];afterEach(()=>{cleanup.splice(0).forEach(f=>f());vi.useRealTimers()});
it('does not run full-library maintenance on restart or idle timers',async()=>{
 vi.useFakeTimers();let batches=0;const store={requeueFailedDreams:vi.fn(),nextPendingDreamSession:()=>undefined};
 const memory={dreamSession:async()=>0,runMemoryConsolidation:vi.fn(async()=>({state:++batches===1?'running':'completed',pendingRecords:batches===1?2:0,errorRecords:0,heldRecords:0}))};
 const coordinator=new DreamCoordinator(store as any,memory);cleanup.push(()=>coordinator.dispose());coordinator.resumePending();await coordinator.waitForIdle();expect(batches).toBe(0);await vi.advanceTimersByTimeAsync(30_000);await coordinator.waitForIdle();expect(batches).toBe(0);await vi.advanceTimersByTimeAsync(90_000);expect(batches).toBe(0);
});
it('held/error-only work is not a hot retry loop and disposal cancels future maintenance',async()=>{
 vi.useFakeTimers();const memory={dreamSession:async()=>0,runMemoryConsolidation:vi.fn(async()=>({state:'running',pendingRecords:0,errorRecords:1,heldRecords:1}))};
 const coordinator=new DreamCoordinator({requeueFailedDreams:vi.fn(),nextPendingDreamSession:()=>undefined} as any,memory);cleanup.push(()=>coordinator.dispose());coordinator.resumePending();await coordinator.waitForIdle();await vi.advanceTimersByTimeAsync(300_000);expect(memory.runMemoryConsolidation).not.toHaveBeenCalled();
});
