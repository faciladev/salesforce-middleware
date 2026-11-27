@IsTest
private class MiddlewarePublisherTest {
    private class Answer implements HttpCalloutMock {
        public Integer status;
        public Boolean throwInstead = false;
        public Answer(Integer status) { this.status = status; }
        public HttpResponse respond(HttpRequest request) {
            if (throwInstead) {
                throw new CalloutException('connection refused');
            }
            HttpResponse response = new HttpResponse();
            response.setStatusCode(status);
            response.setBody('{"error":"unknown source"}');
            return response;
        }
    }

    private static List<Map<String, Object>> messages() {
        return new List<Map<String, Object>>{
            new Map<String, Object>{ 'type' => 'Contact', 'key' => '003A', 'version' => '2026-11-26T10:00:00.000Z', 'payload' => new Map<String, Object>() }
        };
    }

    @IsTest
    static void publishesAnErrorEventWhenTheMiddlewareRefuses() {
        Test.setMock(HttpCalloutMock.class, new Answer(401));
        Test.startTest();
        System.enqueueJob(new MiddlewarePublisher('Middleware', 'salesforce', 'Contact', messages()));
        Test.stopTest();
        System.assertEquals(1, MiddlewarePublisher.published.size());
        Middleware_Error__e event = MiddlewarePublisher.published[0];
        System.assertEquals(401, event.Status_Code__c);
        System.assertEquals('003A', event.Record_Ids__c);
        System.assert(event.Error__c.contains('unknown source'));
    }

    @IsTest
    static void publishesAnErrorEventWhenTheCalloutFails() {
        Answer answer = new Answer(202);
        answer.throwInstead = true;
        Test.setMock(HttpCalloutMock.class, answer);
        Test.startTest();
        System.enqueueJob(new MiddlewarePublisher('Middleware', 'salesforce', 'Contact', messages()));
        Test.stopTest();
        System.assertEquals(1, MiddlewarePublisher.published.size());
        System.assert(MiddlewarePublisher.published[0].Error__c.contains('connection refused'));
    }

    @IsTest
    static void publishesNothingWhenAccepted() {
        Test.setMock(HttpCalloutMock.class, new Answer(202));
        Test.startTest();
        System.enqueueJob(new MiddlewarePublisher('Middleware', 'salesforce', 'Contact', messages()));
        Test.stopTest();
        System.assertEquals(0, MiddlewarePublisher.published.size());
    }
}
