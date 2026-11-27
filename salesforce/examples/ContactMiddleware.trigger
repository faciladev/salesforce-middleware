// Example: send Contact changes to the middleware. Deploy it with its .trigger-meta.xml next to it,
// and list in the last argument every field a route on the middleware maps from.
trigger ContactMiddleware on Contact (after insert, after update) {
    MiddlewareDispatcher.dispatch(Trigger.new, 'Contact', 'Id', new List<String>{ 'FirstName', 'LastName', 'Email', 'Phone' });
}
