# Salesforce sales objects

This example shows the sales objects in the bundled demo. Run it from the project root with Node.js 24 or newer.

```bash
node skills/sf-model-explore/scripts/sf-model.mjs diagram --source demo \
  --objects Account,Contact,Lead,Campaign,CampaignMember,Opportunity,OpportunityLineItem,Pricebook2,PricebookEntry,Product2 \
  --depth 0 --fields keys
```

10 objects, 15 relationships.

```mermaid
erDiagram
  Account["Account (OWD Read)"] {
    id Id PK
    string Name "required"
    reference OwnerId FK "required"
    reference ParentId FK
    reference Region__c FK
  }
  Campaign["Campaign (OWD FullAccess)"] {
    id Id PK
    string Name "required"
    reference OwnerId FK "required"
    reference ParentId FK
  }
  CampaignMember["CampaignMember (OWD ControlledByCampaign)"] {
    reference CampaignId FK "required"
    reference ContactId FK
    id Id PK
    reference LeadId FK
  }
  Contact["Contact (OWD ControlledByParent, conflicting evidence)"] {
    reference AccountId FK
    id Id PK
    reference OwnerId FK "required"
    reference ReportsToId FK
  }
  Lead["Lead (OWD ReadWriteTransfer)"] {
    id Id PK
    reference OwnerId FK "polymorphic: Group, User; required"
  }
  Opportunity["Opportunity (OWD Private)"] {
    reference AccountId FK
    reference CampaignId FK
    id Id PK
    string Name "required"
    reference OwnerId FK "required"
    reference Pricebook2Id FK
  }
  OpportunityLineItem["OpportunityLineItem (OWD ControlledByParent)"] {
    id Id PK
    reference OpportunityId FK "required"
    reference PricebookEntryId FK
    reference Product2Id FK
  }
  Pricebook2["Pricebook2 (OWD ReadSelect)"] {
    id Id PK
    string Name "required"
  }
  PricebookEntry["PricebookEntry (OWD ControlledByParent)"] {
    id Id PK
    reference Pricebook2Id FK "required"
    reference Product2Id FK "required"
  }
  Product2["Product2 (OWD Read)"] {
    id Id PK
    string Name "required"
  }
  Account |o..o{ Account : "ParentId"
  Campaign |o..o{ Campaign : "ParentId"
  Campaign ||..o{ CampaignMember : "CampaignId"
  Contact |o..o{ CampaignMember : "ContactId"
  Lead |o..o{ CampaignMember : "LeadId"
  Account |o..o{ Contact : "AccountId"
  Contact |o..o{ Contact : "ReportsToId"
  Account |o..o{ Opportunity : "AccountId"
  Campaign |o..o{ Opportunity : "CampaignId"
  Pricebook2 |o..o{ Opportunity : "Pricebook2Id"
  Opportunity ||..o{ OpportunityLineItem : "OpportunityId"
  PricebookEntry |o..o{ OpportunityLineItem : "PricebookEntryId"
  Product2 |o..o{ OpportunityLineItem : "Product2Id"
  Pricebook2 ||..o{ PricebookEntry : "Pricebook2Id"
  Product2 ||..o{ PricebookEntry : "Product2Id"
```

The demo gives Contact two different internal sharing defaults. To inspect the evidence behind its box label, run `node skills/sf-model-sharing/scripts/sf-model.mjs sharing --source demo --objects Contact`.
