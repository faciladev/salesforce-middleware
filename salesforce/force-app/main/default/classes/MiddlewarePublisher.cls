/**
 * Posts messages to the middleware, 200 per request, through a Named Credential that adds the
 * x-source-token header. Any answer other than 202, and any callout exception, is published as a
 * Middleware_Error__e with the record keys and the reason.
 */
public with sharing class MiddlewarePublisher implements Queueable, Database.AllowsCallouts {
    @TestVisible
    static List<Middleware_Error__e> published = new List<Middleware_Error__e>();

    private final String namedCredential;
    private final String source;
    private final String type;
    private final List<Map<String, Object>> messages;

    public MiddlewarePublisher(String namedCredential, String source, String type, List<Map<String, Object>> messages) {
        this.namedCredential = namedCredential;
        this.source = source;
        this.type = type;
        this.messages = messages;
    }

    public void execute(QueueableContext context) {
        List<Map<String, Object>> batch = new List<Map<String, Object>>();
        List<Map<String, Object>> rest = new List<Map<String, Object>>();
        for (Integer i = 0; i < messages.size(); i++) {
            if (i < MiddlewareDispatcher.CHUNK) {
                batch.add(messages[i]);
            } else {
                rest.add(messages[i]);
            }
        }
        send(batch);
        if (rest.isEmpty()) {
            return;
        }
        MiddlewarePublisher next = new MiddlewarePublisher(namedCredential, source, type, rest);
        if (Test.isRunningTest()) {
            // Apex tests can't chain Queueable jobs; send the rest in this one.
            next.execute(context);
        } else {
            System.enqueueJob(next);
        }
    }

    private void send(List<Map<String, Object>> batch) {
        HttpRequest request = new HttpRequest();
        request.setEndpoint('callout:' + namedCredential + '/messages/' + source);
        request.setMethod('POST');
        request.setHeader('Content-Type', 'application/json');
        request.setTimeout(30000);
        request.setBody(JSON.serialize(new Map<String, Object>{ 'messages' => batch }));
        try {
            HttpResponse response = new Http().send(request);
            if (response.getStatusCode() != 202) {
                fail(type, MiddlewareDispatcher.keysFrom(batch), response.getStatusCode(), response.getBody());
            }
        } catch (Exception e) {
            fail(type, MiddlewareDispatcher.keysFrom(batch), null, e.getTypeName() + ': ' + e.getMessage());
        }
    }

    public static void fail(String type, List<String> keys, Integer statusCode, String error) {
        Middleware_Error__e event = new Middleware_Error__e(
            Record_Type__c = type,
            Record_Ids__c = String.join(keys, ',').left(131072),
            Status_Code__c = statusCode,
            Error__c = (error == null ? '' : error).left(32768)
        );
        published.add(event);
        EventBus.publish(event);
    }
}
