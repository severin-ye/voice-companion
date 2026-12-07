import {expect,it} from "vitest";
import {dreamMemoryResultLabel} from "../src/lib/dream-status.js";
it("distinguishes existing, rejected and failed without calling them no memory",()=>{
 expect(dreamMemoryResultLabel({memoryCount:0,memoryReceipt:{status:"rejected",written:0,existing:1,rejected:1,failed:0,cardIds:[],reasons:[]}})).toContain("已有 1");
 expect(dreamMemoryResultLabel({memoryCount:0,memoryReceipt:{status:"failed",written:0,existing:0,rejected:0,failed:1,cardIds:[],reasons:[]}})).toContain("失败 1");
 expect(dreamMemoryResultLabel({memoryCount:0})).toContain("未记录细分原因");
});
