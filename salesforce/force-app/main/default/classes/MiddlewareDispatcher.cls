/**
 * Hands changed records to the middleware. Call it from an after insert / after update trigger:
 *
 *     MiddlewareDispatcher.dispatch(Trigger.new, 'Contact', 'Id', new List<String>{ 'LastName', 'Email' });
 *
 * - Nothing is sent unless Middleware_Settings__mdt.Default has Enabled__c checked.
 * - Changes made by the integration user (the middleware's own writes) are skipped, so the two
 *   systems never bounce updates at each other. If that user is configured but doesn't exist in
 *   this org (a sandbox username suffix, say), nothing is sent and a Middleware_Error__e says why,
 *   rather than the sender quietly doing nothing.
 * - Each record becomes one message: its key, its SystemModstamp as the version, and the listed
 *   fields as the payload. The middleware orders messages by that version.
 * - One Queueable job per call, never one callout per record, so bulk updates stay within limits.
 */
public with sharing class MiddlewareDispatcher {
    public static final Integer CHUNK = 200;

    @TestVisible
    static Middleware_Settings__mdt settingsOverride;

    public static void dispatch(List<SObject> records, String type) {
        dispatch(records, type, 'Id', new List<String>());
    }

    public static void dispatch(List<SObject> records, String type, String keyField, List<String> payloadFields) {
        Middleware_Settings__mdt settings = settings();
        if (settings == null || !settings.Enabled__c || records == null || records.isEmpty()) {
            return;
        }

        Id integrationUser;
        if (String.isNotBlank(settings.Integration_Username__c)) {
            List<User> found = [SELECT Id FROM User WHERE Username = :settings.Integration_Username__c LIMIT 1];
            if (found.isEmpty()) {
                MiddlewarePublisher.fail(type, keysOf(records, 'Id'), null,
                    'Integration user ' + settings.Integration_Username__c + ' does not exist in this org; nothing was sent. '
                    + 'Correct Middleware_Settings__mdt.Default.Integration_Username__c.');
                return;
            }
            integrationUser = found[0].Id;
        }

        List<Map<String, Object>> messages = new List<Map<String, Object>>();
        List<String> missingKey = new List<String>();
        for (SObject record : records) {
            if (integrationUser != null && (Id) record.get('LastModifiedById') == integrationUser) {
                continue;
            }
            Object key = record.get(keyField);
            if (key == null) {
                missingKey.add(String.valueOf(record.get('Id')));
                continue;
            }
            Map<String, Object> payload = new Map<String, Object>();
            for (String field : payloadFields) {
                payload.put(field, record.get(field));
            }
            Datetime stamp = (Datetime) record.get('SystemModstamp');
            messages.add(new Map<String, Object>{
                'type' => type,
                'key' => String.valueOf(key),
                'version' => stamp.formatGmt('yyyy-MM-dd\'T\'HH:mm:ss.SSS\'Z\''),
                'payload' => payload
            });
        }

        if (!missingKey.isEmpty()) {
            MiddlewarePublisher.fail(type, missingKey, null, keyField + ' is blank on these records, so they could not be sent.');
        }
        if (messages.isEmpty()) {
            return;
        }
        if (Limits.getQueueableJobs() >= Limits.getLimitQueueableJobs()) {
            MiddlewarePublisher.fail(type, keysFrom(messages), null,
                'No Queueable job left in this transaction, so these records were not sent.');
            return;
        }
        System.enqueueJob(new MiddlewarePublisher(settings.Named_Credential__c, settings.Source__c, type, messages));
    }

    private static Middleware_Settings__mdt settings() {
        if (settingsOverride != null) {
            return settingsOverride;
        }
        return Middleware_Settings__mdt.getInstance('Default');
    }

    private static List<String> keysOf(List<SObject> records, String field) {
        List<String> keys = new List<String>();
        for (SObject r : records) {
            keys.add(String.valueOf(r.get(field)));
        }
        return keys;
    }

    public static List<String> keysFrom(List<Map<String, Object>> messages) {
        List<String> keys = new List<String>();
        for (Map<String, Object> m : messages) {
            keys.add((String) m.get('key'));
        }
        return keys;
    }
}
