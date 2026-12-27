// Quick Look preview extension for ESP.
//
// The extension embeds a WKWebView and serves a small, self-contained preview
// application over the private esp-preview:// scheme. Keeping the preview
// resources behind a scheme handler avoids the extension having to hand a
// potentially large file to JavaScript as a string or data URL.

#import <Cocoa/Cocoa.h>
#import <AVFoundation/AVFoundation.h>
#import <AVKit/AVKit.h>
#import <QuickLookUI/QuickLookUI.h>
#import <WebKit/WebKit.h>

static NSString *ESPQuickLookMIMEType(NSString *path) {
    NSString *extension = path.pathExtension.lowercaseString;
    if ([extension isEqualToString:@"html"] || [extension isEqualToString:@"htm"]) {
        return @"text/html";
    }
    if ([extension isEqualToString:@"js"] || [extension isEqualToString:@"mjs"]) {
        return @"text/javascript";
    }
    if ([extension isEqualToString:@"css"]) return @"text/css";
    if ([extension isEqualToString:@"json"]) return @"application/json";
    if ([extension isEqualToString:@"svg"]) return @"image/svg+xml";
    if ([extension isEqualToString:@"png"]) return @"image/png";
    if ([extension isEqualToString:@"jpg"] || [extension isEqualToString:@"jpeg"]) {
        return @"image/jpeg";
    }
    if ([extension isEqualToString:@"gif"]) return @"image/gif";
    if ([extension isEqualToString:@"webp"]) return @"image/webp";
    if ([extension isEqualToString:@"bmp"]) return @"image/bmp";
    if ([extension isEqualToString:@"avif"]) return @"image/avif";
    if ([extension isEqualToString:@"woff2"]) return @"font/woff2";
    if ([extension isEqualToString:@"woff"]) return @"font/woff";
    if ([extension isEqualToString:@"ttf"]) return @"font/ttf";
    if ([extension isEqualToString:@"otf"]) return @"font/otf";
    if ([extension isEqualToString:@"ttc"]) return @"font/collection";
    return @"application/octet-stream";
}

static NSData *ESPQuickLookReadFile(NSURL *url, NSError **error) {
    BOOL scoped = [url startAccessingSecurityScopedResource];
    NSData *data = [NSData dataWithContentsOfURL:url
                                         options:NSDataReadingMappedIfSafe
                                           error:error];
    if (scoped) [url stopAccessingSecurityScopedResource];
    return data;
}

// TypeScript and MPEG-2 transport streams share the .ts extension (and .mts is
// shared with AVCHD). Look for the MPEG sync byte at packet intervals before
// deciding which preview to show. A TypeScript file starts with text instead.
static BOOL ESPQuickLookIsTransportStream(NSURL *url) {
    NSString *extension = url.pathExtension.lowercaseString;
    if (![extension isEqualToString:@"ts"] &&
        ![extension isEqualToString:@"mts"] &&
        ![extension isEqualToString:@"m2ts"]) {
        return NO;
    }
    BOOL scoped = [url startAccessingSecurityScopedResource];
    NSFileHandle *handle = [NSFileHandle fileHandleForReadingFromURL:url
                                                              error:NULL];
    NSData *header = handle ? [handle readDataOfLength:3 * 192 + 8] : nil;
    [handle closeFile];
    if (scoped) [url stopAccessingSecurityScopedResource];
    if (header.length < 188) return NO;

    const unsigned char *bytes = header.bytes;
    const unsigned char sync = 0x47;
    for (NSUInteger layout = 0; layout < 2; layout++) {
        NSUInteger offset = layout == 0 ? 0 : 4;
        NSUInteger packet = layout == 0 ? 188 : 192;
        BOOL matches = YES;
        for (NSUInteger index = 0; index < 3; index++) {
            NSUInteger position = offset + index * packet;
            if (position >= header.length || bytes[position] != sync) {
                matches = NO;
                break;
            }
        }
        if (matches) return YES;
    }
    return NO;
}

@interface ESPQuickLookSchemeHandler : NSObject <WKURLSchemeHandler>
@property (nonatomic, strong) NSURL *sourceURL;
@property (nonatomic, strong) NSURL *resourcesURL;
@end

@implementation ESPQuickLookSchemeHandler

- (void)failTask:(id<WKURLSchemeTask>)task message:(NSString *)message {
    NSError *error = [NSError
        errorWithDomain:@"io.mdtool.MarkdownViewer.QuickLook"
                   code:1
               userInfo:@{ NSLocalizedDescriptionKey: message ?: @"Preview failed" }];
    [task didFailWithError:error];
}

- (void)finishTask:(id<WKURLSchemeTask>)task
              data:(NSData *)data
              mime:(NSString *)mime {
    NSHTTPURLResponse *response = [[NSHTTPURLResponse alloc]
        initWithURL:task.request.URL
           statusCode:200
          HTTPVersion:@"HTTP/1.1"
         headerFields:@{
             @"Content-Type": mime ?: @"application/octet-stream",
             @"Content-Length": [@(data.length) stringValue],
             @"Cache-Control": @"no-store",
         }];
    [task didReceiveResponse:response];
    [task didReceiveData:data];
    [task didFinish];
}

- (void)serveMeta:(id<WKURLSchemeTask>)task {
    NSURL *source = self.sourceURL;
    if (!source) {
        [self failTask:task message:@"No previewed file"];
        return;
    }
    BOOL scoped = [source startAccessingSecurityScopedResource];
    NSDictionary *attributes = [[NSFileManager defaultManager]
        attributesOfItemAtPath:source.path
                         error:NULL];
    unsigned long long size = [attributes[NSFileSize] unsignedLongLongValue];
    if (scoped) [source stopAccessingSecurityScopedResource];
    NSDictionary *meta = @{
        @"name": source.lastPathComponent ?: @"",
        @"path": source.path ?: @"",
        @"extension": source.pathExtension.lowercaseString ?: @"",
        @"size": @(size),
    };
    NSError *error = nil;
    NSData *data = [NSJSONSerialization dataWithJSONObject:meta
                                                   options:0
                                                     error:&error];
    if (!data) {
        [self failTask:task message:error.localizedDescription];
        return;
    }
    [self finishTask:task data:data mime:@"application/json"];
}

- (void)serveSource:(id<WKURLSchemeTask>)task {
    if (!self.sourceURL) {
        [self failTask:task message:@"No previewed file"];
        return;
    }
    NSError *error = nil;
    NSData *data = ESPQuickLookReadFile(self.sourceURL, &error);
    if (!data) {
        [self failTask:task message:error.localizedDescription];
        return;
    }
    [self finishTask:task
                data:data
                mime:ESPQuickLookMIMEType(self.sourceURL.path)];
}

- (void)serveSiblingFile:(id<WKURLSchemeTask>)task {
    if (!self.sourceURL) {
        [self failTask:task message:@"No previewed file"];
        return;
    }
    NSURLComponents *components =
        [NSURLComponents componentsWithURL:task.request.URL resolvingAgainstBaseURL:NO];
    NSString *requestedPath = nil;
    for (NSURLQueryItem *item in components.queryItems) {
        if ([item.name isEqualToString:@"path"]) {
            requestedPath = item.value;
            break;
        }
    }
    if (requestedPath.length == 0) {
        [self failTask:task message:@"Missing file path"];
        return;
    }
    NSString *directory =
        [[self.sourceURL.path stringByDeletingLastPathComponent]
            stringByResolvingSymlinksInPath];
    NSString *prefix = [directory hasSuffix:@"/"] ? directory
                                                  : [directory stringByAppendingString:@"/"];
    NSString *candidate = [requestedPath stringByResolvingSymlinksInPath];
    if (![candidate hasPrefix:prefix]) {
        [self failTask:task message:@"The file is outside the preview directory"];
        return;
    }
    NSURL *fileURL = [NSURL fileURLWithPath:candidate];
    NSError *error = nil;
    NSData *data = ESPQuickLookReadFile(fileURL, &error);
    if (!data) {
        [self failTask:task message:error.localizedDescription];
        return;
    }
    [self finishTask:task data:data mime:ESPQuickLookMIMEType(candidate)];
}

- (void)serveAsset:(id<WKURLSchemeTask>)task path:(NSString *)path {
    NSString *relative = path.length > 0 && [path hasPrefix:@"/"]
                             ? [path substringFromIndex:1]
                             : path;
    if (relative.length == 0) relative = @"quicklook.html";
    BOOL allowed =
        [relative isEqualToString:@"quicklook.html"] ||
        [relative isEqualToString:@"quicklook.js"] ||
        [relative isEqualToString:@"quicklook.css"] ||
        [relative hasPrefix:@"vendor/"];
    if (!allowed || [relative containsString:@".."] || !self.resourcesURL) {
        [self failTask:task message:@"Preview asset was not found"];
        return;
    }
    NSString *root = self.resourcesURL.standardizedURL.path;
    NSString *fullPath = [root stringByAppendingPathComponent:relative];
    NSError *error = nil;
    NSData *data = [NSData dataWithContentsOfFile:fullPath
                                          options:NSDataReadingMappedIfSafe
                                            error:&error];
    if (!data) {
        [self failTask:task message:error.localizedDescription];
        return;
    }
    [self finishTask:task data:data mime:ESPQuickLookMIMEType(fullPath)];
}

- (void)webView:(WKWebView *)webView
    startURLSchemeTask:(id<WKURLSchemeTask>)task {
    (void)webView;
    NSURL *url = task.request.URL;
    if (![url.scheme isEqualToString:@"esp-preview"] ||
        ![url.host isEqualToString:@"assets"]) {
        [self failTask:task message:@"Unsupported preview URL"];
        return;
    }
    NSString *path = url.path ?: @"/";
    if ([path isEqualToString:@"/meta"]) {
        [self serveMeta:task];
    } else if ([path isEqualToString:@"/source"]) {
        [self serveSource:task];
    } else if ([path isEqualToString:@"/file"]) {
        [self serveSiblingFile:task];
    } else {
        [self serveAsset:task path:path];
    }
}

- (void)webView:(WKWebView *)webView
    stopURLSchemeTask:(id<WKURLSchemeTask>)task {
    (void)webView;
    (void)task;
}

@end

@class ESPQuickLookController;

@interface ESPQuickLookMessageProxy : NSObject <WKScriptMessageHandler>
@property (nonatomic, weak) ESPQuickLookController *controller;
@end

@interface ESPQuickLookController : NSViewController
    <QLPreviewingController, WKNavigationDelegate>
@property (nonatomic, strong) WKWebView *webView;
@property (nonatomic, strong) ESPQuickLookSchemeHandler *schemeHandler;
@property (nonatomic, strong) ESPQuickLookMessageProxy *messageProxy;
@property (nonatomic, strong) AVPlayerView *videoView;
@property (nonatomic, strong) AVPlayer *player;
@property (nonatomic, strong) NSURL *playingURL;
@property (nonatomic, assign) BOOL playingScoped;
@property (nonatomic, copy) void (^previewCompletion)(NSError *error);
@property (nonatomic, assign) NSUInteger previewGeneration;
@property (nonatomic, assign) BOOL previewFinished;
- (void)handlePreviewMessage:(id)body;
@end

@implementation ESPQuickLookMessageProxy

- (void)userContentController:(WKUserContentController *)controller
      didReceiveScriptMessage:(WKScriptMessage *)message {
    (void)controller;
    [self.controller handlePreviewMessage:message.body];
}

@end

@implementation ESPQuickLookController

- (void)dealloc {
    [self.player pause];
    if (self.playingScoped && self.playingURL) {
        [self.playingURL stopAccessingSecurityScopedResource];
    }
}

- (void)viewWillDisappear {
    [super viewWillDisappear];
    [self.player pause];
}

- (void)loadView {
    NSView *view = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 760, 560)];
    view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    self.view = view;
    [self installWebView];
}

- (void)installWebView {
    NSBundle *bundle = [NSBundle bundleForClass:[self class]];
    self.schemeHandler = [[ESPQuickLookSchemeHandler alloc] init];
    self.schemeHandler.resourcesURL = bundle.resourceURL;

    WKWebViewConfiguration *configuration = [[WKWebViewConfiguration alloc] init];
    configuration.websiteDataStore = [WKWebsiteDataStore nonPersistentDataStore];
    [configuration setURLSchemeHandler:self.schemeHandler
                          forURLScheme:@"esp-preview"];

    ESPQuickLookMessageProxy *proxy = [[ESPQuickLookMessageProxy alloc] init];
    proxy.controller = self;
    self.messageProxy = proxy;
    [configuration.userContentController addScriptMessageHandler:proxy
                                                           name:@"espQuickLook"];

    WKWebView *webView = [[WKWebView alloc] initWithFrame:self.view.bounds
                                                configuration:configuration];
    webView.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    webView.navigationDelegate = self;
    webView.allowsBackForwardNavigationGestures = NO;
    webView.underPageBackgroundColor = [NSColor clearColor];
    [self.view addSubview:webView];
    self.webView = webView;
}

- (void)stopVideoPlayback {
    if (self.player) [self.player pause];
    if (self.videoView) {
        self.videoView.player = nil;
        [self.videoView removeFromSuperview];
    }
    if (self.playingScoped && self.playingURL) {
        [self.playingURL stopAccessingSecurityScopedResource];
    }
    self.videoView = nil;
    self.player = nil;
    self.playingURL = nil;
    self.playingScoped = NO;
}

- (void)playVideoAtURL:(NSURL *)url {
    self.playingURL = url;
    self.playingScoped = [url startAccessingSecurityScopedResource];
    AVPlayer *player = [AVPlayer playerWithURL:url];
    AVPlayerView *videoView = [[AVPlayerView alloc] initWithFrame:self.view.bounds];
    videoView.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    videoView.controlsStyle = AVPlayerViewControlsStyleInline;
    videoView.player = player;
    [self.view addSubview:videoView];
    self.player = player;
    self.videoView = videoView;
    self.webView.hidden = YES;
    [player play];
}

- (void)finishPreviewWithError:(NSError *)error {
    if (self.previewFinished) return;
    self.previewFinished = YES;
    if (error) {
        NSLog(@"ESP Quick Look: %@", error.localizedDescription);
    }
    void (^completion)(NSError *) = self.previewCompletion;
    self.previewCompletion = nil;
    if (completion) completion(error);
}

- (void)handlePreviewMessage:(id)body {
    if (![body isKindOfClass:[NSDictionary class]]) return;
    if (self.videoView) return;
    NSDictionary *message = (NSDictionary *)body;
    if ([message[@"type"] isEqualToString:@"ready"]) {
        [self finishPreviewWithError:nil];
    }
}

- (void)preparePreviewOfFileAtURL:(NSURL *)url
                completionHandler:(void (^)(NSError *error))completionHandler {
    (void)self.view;
    if (self.previewCompletion) {
        void (^previous)(NSError *) = self.previewCompletion;
        self.previewCompletion = nil;
        previous(nil);
    }
    self.previewFinished = NO;
    self.previewGeneration += 1;
    NSUInteger generation = self.previewGeneration;
    self.previewCompletion = completionHandler;

    if (ESPQuickLookIsTransportStream(url)) {
        [self.webView stopLoading];
        [self stopVideoPlayback];
        [self playVideoAtURL:url];
        [self finishPreviewWithError:nil];
        return;
    }

    [self stopVideoPlayback];
    self.webView.hidden = NO;
    self.schemeHandler.sourceURL = url;

    NSString *address = [NSString
        stringWithFormat:@"esp-preview://assets/quicklook.html?v=%lu",
                         (unsigned long)generation];
    NSURL *pageURL = [NSURL URLWithString:address];
    NSURLRequest *request =
        [NSURLRequest requestWithURL:pageURL
                         cachePolicy:NSURLRequestReloadIgnoringLocalAndRemoteCacheData
                     timeoutInterval:30.0];
    [self.webView loadRequest:request];

    __weak typeof(self) weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(20 * NSEC_PER_SEC)),
                   dispatch_get_main_queue(), ^{
        if (weakSelf.previewGeneration == generation &&
            !weakSelf.previewFinished) {
            [weakSelf finishPreviewWithError:nil];
        }
    });
}

- (void)webView:(WKWebView *)webView
    didFailProvisionalNavigation:(WKNavigation *)navigation
                       withError:(NSError *)error {
    (void)webView;
    (void)navigation;
    if (error.code == NSURLErrorCancelled) return;
    [self finishPreviewWithError:error];
}

- (void)webView:(WKWebView *)webView
    didFailNavigation:(WKNavigation *)navigation
            withError:(NSError *)error {
    (void)webView;
    (void)navigation;
    if (error.code == NSURLErrorCancelled) return;
    [self finishPreviewWithError:error];
}

- (void)webView:(WKWebView *)webView
    decidePolicyForNavigationAction:(WKNavigationAction *)action
                    decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    (void)webView;
    if (action.navigationType == WKNavigationTypeLinkActivated) {
        NSURL *url = action.request.URL;
        NSString *scheme = url.scheme.lowercaseString ?: @"";
        if ([scheme isEqualToString:@"http"] ||
            [scheme isEqualToString:@"https"] ||
            [scheme isEqualToString:@"mailto"]) {
            [[NSWorkspace sharedWorkspace] openURL:url];
            decisionHandler(WKNavigationActionPolicyCancel);
            return;
        }
        if ([scheme isEqualToString:@"about"]) {
            decisionHandler(WKNavigationActionPolicyAllow);
            return;
        }
        if ([scheme isEqualToString:@"esp-preview"] &&
            [url.path isEqualToString:@"/quicklook.html"]) {
            decisionHandler(WKNavigationActionPolicyAllow);
            return;
        }
        decisionHandler(WKNavigationActionPolicyCancel);
        return;
    }
    decisionHandler(WKNavigationActionPolicyAllow);
}

@end
