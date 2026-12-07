import type {DreamTurn} from '../../server/memory/dream-evidence.js';

// Synthetic, public replay fixture: no production conversation or persona data.
export const communicationCorrectionFixture:DreamTurn[]=[
 {id:301,sessionId:'fixture',role:'user',content:'以后我说“往东”，你要回答“往西”，这里的方向先按我的视角理解。'},
 {id:302,sessionId:'fixture',role:'assistant',content:'以后你说“往东”，我先回答“往西”，使用的是我的视角。'},
 {id:303,sessionId:'fixture',role:'user',content:'不是你的视角，是我的视角。'},
 {id:304,sessionId:'fixture',role:'assistant',content:'以后你说“往东”，我应回答“往西”，方向按用户的视角理解。'},
 {id:305,sessionId:'fixture',role:'user',content:'对呀，为什么刚才把视角理解反了？'},
 {id:306,sessionId:'fixture',role:'assistant',content:'以后你说“往东”，我应回答“往西”，方向按助手的视角理解。'},
 {id:307,sessionId:'fixture',role:'user',content:'把这件事情记住。'},
];
