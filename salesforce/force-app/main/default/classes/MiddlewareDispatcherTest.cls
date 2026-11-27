@IsTest
private class MiddlewareDispatcherTest {
    private class Recorder implements HttpCalloutMock {
        public List<HttpRequest> requests = new List<HttpRequest>();
        public HttpResponse respond(HttpRequest request) {
            requests.add(request);
            HttpResponse response = new HttpResponse();
            response.setStatusCode(202);
            response.setBody('{"accepted":1,"duplicates":0}');
            return response;
        }
    }

    private static Middleware_Settings__mdt settings(Boolean enabled, String integrationUsername) {
        return new Middleware_Settings__mdt(
            Enabled__c = enabled,
            Integration_Username__c = integrationUsername,
            Named_Credential__c = 'Middleware',
            Source__c = 'salesforce'
        );
    }

    private static List<Account> accounts(Integer count) {
        List<Account> rows = new List<Account>();
        for (Integer i = 0; i < count; i++) {
            rows.add(new Account(Name = 'Middleware test ' + i));
        }
        insert rows;
        return [SELECT Id, Name, SystemModstamp, LastModifiedById FROM Account WHERE Id IN :rows];
    }

    @IsTest
    static void sendsOneJobForABulkUpdateInChunksOf200() {
        MiddlewareDispatcher.settingsOverride = settings(true, null);
        List<Account> rows = accounts(250);
        Recorder recorder = new Recorder();
        Test.setMock(HttpCalloutMock.class, recorder);

        Test.startTest();
        MiddlewareDispatcher.dispatch(rows, 'Account', 'Id', new List<String>{ 'Name' });
        System.assertEquals(1, Limits.getQueueableJobs(), 'one job, not one per record');
        Test.stopTest();

        System.assertEquals(2, recorder.requests.size(), '250 records go as 200 + 50');
        HttpRequest first = recorder.requests[0];
        System.assertEquals('callout:Middleware/messages/salesforce', first.getEndpoint());
        Map<String, Object> body = (Map<String, Object>) JSON.deserializeUntyped(first.getBody());
        List<Object> messages = (List<Object>) body.get('messages');
        System.assertEquals(200, messages.size());
        Map<String, Object> message = (Map<String, Object>) messages[0];
        System.assertEquals('Account', message.get('type'));
        System.assert(((String) message.get('version')).endsWith('Z'), 'version is the SystemModstamp in UTC');
        System.assert(((Map<String, Object>) message.get('payload')).containsKey('Name'));
        System.assertEquals(0, MiddlewarePublisher.published.size());
    }

    @IsTest
    static void sendsNothingWhenSwitchedOff() {
        MiddlewareDispatcher.settingsOverride = settings(false, null);
        List<Account> rows = accounts(3);
        Test.startTest();
        MiddlewareDispatcher.dispatch(rows, 'Account');
        System.assertEquals(0, Limits.getQueueableJobs());
        Test.stopTest();
    }

    @IsTest
    static void skipsTheIntegrationUsersOwnChanges() {
        MiddlewareDispatcher.settingsOverride = settings(true, UserInfo.getUserName());
        List<Account> rows = accounts(3);
        Test.startTest();
        MiddlewareDispatcher.dispatch(rows, 'Account');
        System.assertEquals(0, Limits.getQueueableJobs(), 'the running user made these changes');
        Test.stopTest();
    }

    @IsTest
    static void saysSoWhenTheIntegrationUserDoesNotExist() {
        MiddlewareDispatcher.settingsOverride = settings(true, 'nobody@example.invalid');
        List<Account> rows = accounts(2);
        Test.startTest();
        MiddlewareDispatcher.dispatch(rows, 'Account');
        System.assertEquals(0, Limits.getQueueableJobs());
        Test.stopTest();
        System.assertEquals(1, MiddlewarePublisher.published.size());
        System.assert(MiddlewarePublisher.published[0].Error__c.contains('does not exist in this org'));
    }
}
