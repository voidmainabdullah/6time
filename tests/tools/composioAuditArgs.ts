/** Synthetic examples for narrow reviewed provider contracts. They are NEVER sent to actual services.
 * Used only after the publicly documented field map validates the exact shape. If docs or guards disagree, preserve the refusal. */
const id='audit-fixture', domain='fixture.example', email='audit@fixture.example', phone='+12025550101', sourcePhone='+12025550102', callerPhone='+12025550103'
const from='2035-01-02T10:00:00Z',to='2035-01-03T10:00:00Z',day1='2035-01-02',day2='2035-01-03'
const address={street_address1:'1 Synthetic Street',city:'Test',state:'NY',postal_code:'12345'}
const twilio='AC00000000000000000000000000000000'
const examples: Record<string,Record<string,unknown>>={
 _21RISK_GET_COMPLIANCE:{top:10}, _21RISK_GET_ITEMS:{top:10},
 AIRCALL_START_OUTBOUND_CALL:{id:42,number_id:12,to:phone},
 APOLLO_ORGANIZATION_ENRICHMENT:{domain}, APOLLO_PEOPLE_ENRICHMENT:{first_name:'Fixture',last_name:'Person',domain},
 AVOMA_LIST_SCORECARD_EVALUATIONS:{from_date:day1,to_date:day2},AVOMA_LIST_SNIPPETS:{from_date:day1,to_date:day2},AVOMA_LIST_TRANSCRIPTIONS:{from_date:day1,to_date:day2},
 BOX_CREATE_FOLDER:{name:'Synthetic folder',parent__id:'0'},BOX_GET_METADATA_INSTANCE_ON_FILE:{scope:'global',file_id:id,template_key:id},
 CAL_GET_AVAILABLE_SLOTS_INFO:{startTime:from,endTime:to,eventTypeId:1},
 CALENDLY_LIST_EVENT_TYPE_AVAILABLE_TIMES:{start_time:from,end_time:to,event_type:'https://api.calendly.com/event_types/audit-fixture'},CALENDLY_LIST_USER_BUSY_TIMES:{start_time:from,end_time:to,user:'https://api.calendly.com/users/audit-fixture'},
 CALLRAIL_CREATE_OUTBOUND_CALL:{account_id:id,caller_id:callerPhone,business_phone_number:sourcePhone,customer_phone_number:phone},
 CALLRAIL_SEND_TEXT_MESSAGE:{account_id:id,company_id:id,tracking_number:sourcePhone,customer_phone_number:phone,content:'Synthetic reply'},
 CLICKSEND_CREATE_SMS_SEND:{messages:[{to:phone,body:'Synthetic reply'}]},CLICKSEND_GET_SMS_HISTORY:{q:phone,limit:10},CLICKSEND_GET_SMS_INBOUND:{q:phone,limit:10},
 CRUNCHBASE_GET_ENTITY:{entity_id:id,collection:'organizations'},DIALPAD_SEND_SMS_WITH_OPTIONAL_MEDIA_AND_GROUP_SENDER:{user_id:42,to_numbers:[phone],text:'Synthetic reply'},
 DROPBOX_COPY_FILE_OR_FOLDER:{from_path:'/Audit/source.txt',to_path:'/Audit/copy.txt'},DROPBOX_MOVE_FILE_OR_FOLDER:{from_path:'/Audit/source.txt',to_path:'/Archive/source.txt'},
 DROPCONTACT_ENRICH_CONTACTS:{data:[{first_name:'Fixture',last_name:'Tester',company:'Synthetic Company'}]},
 ENIGMA_KYB_VERIFICATION:{name:'Synthetic Company',address},ENIGMA_MATCH_BUSINESS:{name:'Synthetic Company',address,business_entity_type:'business'},
 ENIGMA_SCREENING_VERIFICATION:{tag:id,searches:[{type:'ENTITY',entity_description:{org_name:['Synthetic Company'],country_of_affiliation:['US'],address:['1 Synthetic Street, Test NY 12345']}}]},
 EXCEL_UPDATE_RANGE:{item_id:id,worksheet_id:id,address:'A1',values:[['Synthetic']]},EXCEL_UPDATE_SHAREPOINT_RANGE:{item_id:id,site_id:id,worksheet_id:id,address:'A1',values:[['Synthetic']]},
 FACEBOOK_SEND_MESSAGE:{page_id:'123456789',recipient_id:'987654321',message_text:'Synthetic reply',messaging_type:'RESPONSE'},
 FIREFLIES_GET_MEETING_ANALYTICS:{start_time:from,end_time:to},FULLENRICH_LOOKUP_COMPANY:{domain},FULLENRICH_LOOKUP_PEOPLE:{email},
 GONG_CREATE_ACTIVITY_SCORECARDS_REPORT:{filter__callFromDate:day1,filter__callToDate:day2},GONG_GET_CALL_TRANSCRIPT:{filter:{callIds:[id]}},
 GONG_LIST_ALL_COACHING_METRICS_V2_COACHING:{from:day1,to:day2,manager__id:id,workspace__id:id},GONG_RETRIEVE_FILTERED_CALL_DETAILS:{filter__fromDateTime:from,filter__toDateTime:to},
 GOOGLE_ADDRESS_VALIDATION_VALIDATE_ADDRESS:{address:{addressLines:['1 Synthetic Street'],regionCode:'US',locality:'Test',postalCode:'12345',administrativeArea:'NY'}},
 GOOGLEDOCS_COPY_DOCUMENT:{document_id:id,title:'Synthetic copy'},GOOGLEDOCS_INSERT_TEXT_ACTION:{document_id:id,append_to_end:true,text_to_insert:'Synthetic text'},
 GOOGLEDRIVE_COPY_FILE_ADVANCED:{fileId:id,name:'Synthetic copy',parents:['folder-fixture']},GOOGLEDRIVE_MOVE_FILE:{file_id:id,add_parents:'target-fixture',remove_parents:'source-fixture'},GOOGLEDRIVE_UPDATE_FILE_METADATA_PATCH:{fileId:id,title:'Synthetic rename'},
 GOOGLESHEETS_SPREADSHEETS_VALUES_APPEND:{range:'A1',spreadsheetId:id,valueInputOption:'RAW',values:[['Synthetic']]},GOOGLESHEETS_VALUES_UPDATE:{range:'A1',spreadsheet_id:id,value_input_option:'RAW',values:[['Synthetic']]},
 GOOGLESLIDES_CREATE_PRESENTATION:{title:'Synthetic deck'},GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE:{presentationId:id,requests:[{insertText:{objectId:'shape-fixture',text:'Synthetic text'}}]},GOOGLESLIDES_PRESENTATIONS_COPY_FROM_TEMPLATE:{template_presentation_id:id,new_title:'Synthetic copy',parent_folder_id:'folder-fixture'},GOOGLESLIDES_PRESENTATIONS_GET:{presentationId:id},
 HUNTER_COMPANY_ENRICHMENT:{domain},HUNTER_EMAIL_FINDER:{first_name:'Fixture',last_name:'Person',domain},HUNTER_PEOPLE_ENRICHMENT:{email},
 INSTAGRAM_SEND_TEXT_MESSAGE:{recipient_id:'987654321',text:'Synthetic reply'},LEADIQ_SEARCH_PEOPLE:{id,limit:1},LINKEDIN_GET_COMPANY_INFO:{organization_id:id},
 MICROSOFT_POWERPOINT_UPDATE_PRESENTATION_CONTENT_SAFE:{item_id:id,expected_etag:'etag-fixture',operations:[{type:'add_slide',title:'Synthetic slide'}]},MICROSOFT_POWERPOINT_UPDATE_PRESENTATION_METADATA:{item_id:id,if_match_etag:'etag-fixture'},
 MICROSOFT_WORD_APPEND_CONTENT:{drive_id:id,item_id:id,expected_etag:'etag-fixture',format:'plain',content:'Synthetic paragraph'},MICROSOFT_WORD_CREATE_DOCX:{drive_id:id,parent_folder_id:'folder-fixture',filename:'fixture.docx',blocks:[{type:'paragraph',text:'Synthetic paragraph'}]},MICROSOFT_WORD_REPLACE_TEXT:{drive_id:id,item_id:id,expected_etag:'etag-fixture',find:'Old',replace:'New'},
 ONE_DRIVE_MOVE_ITEM:{itemId:id,driveId:'drive-fixture',parentReference:{id:'folder-fixture',driveId:'drive-fixture'}},ONE_DRIVE_UPDATE_DRIVE_ITEM_METADATA:{item_id:id,drive_id:'drive-fixture',if_match:'etag-fixture',name:'Synthetic rename'},
 PAYPAL_CREATE_INVOICE:{detail:{currency_code:'USD',invoice_number:'FIXTURE-42'},primary_recipients:[{billing_info:{email_address:email}}],items:[{name:'Synthetic invoice',quantity:'1',unit_amount:{currency_code:'USD',value:'125.00'}}],configuration:{allow_tip:false,partial_payment:{allow_partial_payment:false}}},
 RAZORPAY_CREATE_PAYMENT_LINK:{amount:12500,currency:'INR',description:'Synthetic invoice',customer:{email},reference_id:'fixture-42',notify:{sms:false,email:false},reminder_enable:false},
 REALPHONEVALIDATION_VALIDATE_PHONE_TURBO_V3:{phone:'2025550101',output:'json'},
 RING_CENTRAL_RINGEX_CREATE_RING_OUT_CALL:{to:{phoneNumber:phone},field_from:{phoneNumber:sourcePhone}},RING_CENTRAL_RINGEX_CREATE_SMS_MESSAGE:{to:[{phoneNumber:phone}],field_from:{phoneNumber:sourcePhone},text:'Synthetic reply'},
 SHAREPOINT_GRAPH_CREATE_LIST_ITEM:{site_id:id,list_id:id,fields:{Title:'Synthetic item'}},SHAREPOINT_GRAPH_MOVE_DRIVE_ITEM:{item_id:id,drive_id:'drive-fixture',parent_reference:{id:'folder-fixture',drive_id:'drive-fixture'}},SHAREPOINT_GRAPH_RESOLVE_SITE_BY_PATH:{hostname:'fixture.sharepoint.com'},SHAREPOINT_GRAPH_UPDATE_DRIVE_ITEM:{drive_id:id,item_id:id,body:{name:'Synthetic rename'}},SHAREPOINT_GRAPH_UPDATE_LIST_ITEM_FIELDS:{site_id:id,list_id:id,item_id:id,fields:{Title:'Synthetic item'}},
 STRIPE_CREATE_PAYMENT_LINK:{line_items:[{quantity:1,price_data:{currency:'usd',unit_amount:12500,product_data:{name:'Synthetic invoice'}}}]},
 TELEGRAM_GET_CHAT:{chat_id:123456789},TELEGRAM_SEND_MESSAGE:{chat_id:123456789,text:'Synthetic reply',disable_web_page_preview:true},
 TWILIO_FETCH_MESSAGE:{account_sid:twilio,sid:'SMfixture'},TWILIO_LIST_MESSAGE:{account_sid:twilio,to:phone},TWILIO_SEND_SMS:{account_sid:twilio,from_number:sourcePhone,to_number:phone,body:'Synthetic reply'},
 WHATSAPP_SEND_MESSAGE:{phone_number_id:'123456789',to_number:'12025550101',text:'Synthetic reply'},WHOP_LIST_MEMBERSHIPS:{company_id:id},WHOP_LIST_PAYMENTS:{company_id:id},
 ZOOMINFO_ENRICH_COMPANY:{companyWebsite:domain},
 // Newly verified three-provider roadmap candidates. Existing policy tests demand these exact bounded fields.
 ADOBE_ACROBAT_SIGN_LIST_AGREEMENTS:{page_size:10},ADOBE_ACROBAT_SIGN_LIST_LIBRARY_DOCUMENTS:{page_size:10},
 GAINSIGHT_MCP_GET_PORTFOLIO_FILTERS:{entity:'company',originating_user_query:'Read fixture portfolio metadata'},
 GAINSIGHT_MCP_RESOLVE_CUSTOMER:{mode:'resolve',entity_type:'company',search_name:'Synthetic Company',originating_user_query:'Resolve Synthetic Company'},
 OTTER_AI_MCP_OTTER_SEARCH:{query:'Synthetic meeting',page_size:10,include_shared_meetings:false},
 GMAIL_CREATE_FILTER:{criteria:{from:email},action:{addLabelIds:['Label_12']}}
}
export const reviewedExample=(tool:string)=>examples[tool]
