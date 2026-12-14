-- Synthetic rows applied after the four existing production migrations.
INSERT INTO collections (id,name,description,variables_json,created_at,updated_at,pre_request_script,test_script)
VALUES ('audit-col','Audit collection','سلام','[{"id":"cv","key":"base","value":"https://example.test","enabled":true}]',1,2,'DO_NOT_EXECUTE','DO_NOT_EXECUTE');
INSERT INTO collection_items (id,collection_id,parent_id,name,type,sort_order,request_json)
VALUES ('audit-folder','audit-col',NULL,'Folder','folder',0,NULL);
INSERT INTO collection_items (id,collection_id,parent_id,name,type,sort_order,request_json)
VALUES ('audit-request','audit-col','audit-folder','Request','request',0,'{"id":"audit-req","method":"GET","url":"{{base}}/items","params":[],"headers":[],"body":{"type":"none"},"auth":{"type":"none"},"x-unknown":{"preserve":true}}');
INSERT INTO environments (id,name,variables_json,created_at,updated_at)
VALUES ('audit-env','Audit environment','[{"id":"ev","key":"secret","value":"synthetic-only","enabled":false,"secret":true}]',1,2);
UPDATE global_variables SET variables_json='[{"id":"gv","key":"global","value":"retained","enabled":true}]' WHERE id=1;
INSERT INTO history (id,timestamp,method,url,request_json,response_json,status,duration_ms)
VALUES ('audit-history',1,'GET','https://example.test','{"method":"GET","url":"https://example.test"}','{"status":200,"body":"سلام"}',200,1);
INSERT INTO runner_sessions (id,collection_id,config_json,state,progress_json,variable_snapshot_json,created_at,updated_at)
VALUES ('audit-session','audit-col','{"iterations":3}','idle','{"current":0}','{"keep":"me"}',1,2);
