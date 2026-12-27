/*
 * macOS shell for ESP: AppKit window + WKWebView host.
 *
 * The Rust side (src/macos/) owns documents, dirty state and the save pipeline.
 * This file owns the native chrome: the window, the hidden legacy tab strip,
 * the menu bar, the open/save panels, alerts, file watching and the WebKit
 * plumbing. The shared web UI draws the visible header and workspace sidebar.
 */

#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#import <dispatch/dispatch.h>
#import <fcntl.h>
#import <unistd.h>

#import "shell.h"

#define MDV_HEADER_HEIGHT 32.0
#define MDV_TAB_BAR_HEIGHT 32.0
#define MDV_TRAFFIC_INSET 76.0

#if !__has_feature(objc_arc)
#error "This file must be compiled with -fobjc-arc"
#endif

@class MDVTab;
@class MDVWindow;
@class MDVAppDelegate;
@class MDVScriptHandler;

static BOOL gDebug = NO;

static NSMutableDictionary<NSNumber *, MDVWindow *> *gWindows;
static uint64_t MDVActiveWinId(void);

static NSString *MDVTr(NSString *key) {
    if (key.length == 0) {
        return key;
    }
    char buffer[4096];
    size_t length = mdv_rust_translate(key.UTF8String, buffer, sizeof(buffer));
    if (length == 0) {
        return key;
    }
    NSString *value = [[NSString alloc] initWithBytes:buffer
                                               length:length
                                             encoding:NSUTF8StringEncoding];
    return value ?: key;
}

/* ------------------------------------------------------------------------- *
 * Colours
 * ------------------------------------------------------------------------- */

static NSColor *MDVColorRGB(CGFloat r, CGFloat g, CGFloat b) {
    return [NSColor colorWithSRGBRed:r / 255.0 green:g / 255.0 blue:b / 255.0 alpha:1.0];
}

static NSColor *MDVBackground(BOOL dark) {
    return dark ? MDVColorRGB(14, 17, 22) : MDVColorRGB(255, 255, 255);
}

static NSColor *MDVForeground(BOOL dark) {
    return dark ? MDVColorRGB(230, 237, 243) : MDVColorRGB(27, 31, 36);
}

static NSColor *MDVMuted(BOOL dark) {
    return dark ? MDVColorRGB(154, 164, 174) : MDVColorRGB(87, 96, 106);
}

static NSColor *MDVGroup(BOOL dark) {
    return dark ? [NSColor colorWithSRGBRed:1 green:1 blue:1 alpha:0.10]
                : [NSColor colorWithSRGBRed:0 green:0 blue:0 alpha:0.07];
}

static NSColor *MDVHover(BOOL dark) {
    return dark ? [NSColor colorWithSRGBRed:1 green:1 blue:1 alpha:0.07]
                : [NSColor colorWithSRGBRed:0 green:0 blue:0 alpha:0.05];
}

static NSColor *MDVSelected(BOOL dark) {
    return dark ? [NSColor colorWithSRGBRed:1 green:1 blue:1 alpha:0.16]
                : [NSColor colorWithSRGBRed:0 green:0 blue:0 alpha:0.11];
}

static NSColor *MDVDisabled(NSColor *foreground) {
    return [foreground colorWithAlphaComponent:0.35];
}

static CGFloat MDVTabWidthFor(NSString *title, BOOL pinned) {
    CGFloat text = (title.length > 0 ? title.length : 8) * 6.4;
    if (pinned) {
        CGFloat width = 8 + text + 18;
        return fmin(136.0, fmax(68.0, ceil(width)));
    }
    CGFloat width = 8 + text + 24;
    return fmin(220.0, fmax(96.0, ceil(width)));
}

static NSColor *MDVColorFromHex(NSString *hex) {
    NSString *value = hex ?: @"#ffffff";
    if ([value hasPrefix:@"#"]) {
        value = [value substringFromIndex:1];
    }
    unsigned int packed = 0;
    if (value.length == 6) {
        NSScanner *scanner = [NSScanner scannerWithString:value];
        if ([scanner scanHexInt:&packed]) {
            return MDVColorRGB((packed >> 16) & 0xFF, (packed >> 8) & 0xFF, packed & 0xFF);
        }
    }
    return [NSColor whiteColor];
}

static NSString *MDVString(const char *value) {
    return value ? [NSString stringWithUTF8String:value] : nil;
}

/* ------------------------------------------------------------------------- *
 * Debug snapshot (MDVIEW_SNAPSHOT=/path renders the native chrome to PNG)
 * ------------------------------------------------------------------------- */

static void MDVWriteSnapshot(NSView *view, NSString *path) {
    if (!view || path.length == 0) {
        return;
    }
    NSRect bounds = view.bounds;
    if (bounds.size.width < 2 || bounds.size.height < 2) {
        return;
    }
    NSBitmapImageRep *rep = [view bitmapImageRepForCachingDisplayInRect:bounds];
    if (!rep) {
        return;
    }
    [view cacheDisplayInRect:bounds toBitmapImageRep:rep];
    NSData *png = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
    [png writeToFile:path atomically:YES];
}

/* ------------------------------------------------------------------------- *
 * Drawing helpers
 * ------------------------------------------------------------------------- */

@interface MDVBackgroundView : NSView
@property (nonatomic, strong) NSColor *fillColor;
// When set, the fill fades from fillColor at the top to fully transparent at
// the bottom, so scrolling content shows through the title bar.
@property (nonatomic, assign) BOOL fadesOut;
@end

@implementation MDVBackgroundView
// The chrome is an overlay above the web view, and movableByWindowBackground
// does not reliably pick it up. Start the standard window drag ourselves.
- (BOOL)acceptsFirstMouse:(NSEvent *)event {
    return YES;
}
- (void)mouseDown:(NSEvent *)event {
    NSWindow *window = self.window;
    if (!window) {
        return;
    }
    if (event.clickCount == 2) {
        [window performZoom:nil];
        return;
    }
    [window performWindowDragWithEvent:event];
}
- (void)setFillColor:(NSColor *)fillColor {
    _fillColor = fillColor;
    self.needsDisplay = YES;
}
- (void)drawRect:(NSRect)dirtyRect {
    if (!self.fillColor) {
        return;
    }
    if (self.fadesOut) {
        NSColor *clear = [self.fillColor colorWithAlphaComponent:0.0];
        NSGradient *gradient = [[NSGradient alloc] initWithStartingColor:self.fillColor
                                                            endingColor:clear];
        [gradient drawFromPoint:NSMakePoint(NSMinX(self.bounds), NSMaxY(self.bounds))
                        toPoint:NSMakePoint(NSMinX(self.bounds), NSMinY(self.bounds))
                        options:0];
    } else {
        [self.fillColor setFill];
        NSRectFill(self.bounds);
    }
}
@end

/* ------------------------------------------------------------------------- *
 * Flat toolbar controls
 *
 * Borderless icon buttons and a borderless segmented group with a subtle
 * hover fill. Keeping the drawing here (instead of system bezels) is what makes
 * the title-less header look like one flat surface.
 * ------------------------------------------------------------------------- */

@interface MDVFlatButton : NSButton
@property (nonatomic, strong) NSTrackingArea *hoverTracking;
@property (nonatomic, assign) BOOL hovered;
@property (nonatomic, strong) NSColor *hoverColor;
@property (nonatomic, strong) NSColor *foregroundColor;
@property (nonatomic, strong) NSColor *disabledColor;
- (void)applyColors;
@end

@implementation MDVFlatButton

- (instancetype)initWithFrame:(NSRect)frameRect {
    self = [super initWithFrame:frameRect];
    if (self) {
        self.bordered = NO;
        self.focusRingType = NSFocusRingTypeNone;
        self.imagePosition = NSImageOnly;
        self.imageScaling = NSImageScaleProportionallyDown;
    }
    return self;
}

- (NSEdgeInsets)alignmentRectInsets {
    return NSEdgeInsetsZero;
}

- (void)updateTrackingAreas {
    [super updateTrackingAreas];
    if (self.hoverTracking) {
        [self removeTrackingArea:self.hoverTracking];
    }
    self.hoverTracking = [[NSTrackingArea alloc]
        initWithRect:NSZeroRect
             options:NSTrackingMouseEnteredAndExited | NSTrackingActiveInKeyWindow |
                     NSTrackingInVisibleRect
               owner:self
            userInfo:nil];
    [self addTrackingArea:self.hoverTracking];
}

- (void)mouseEntered:(NSEvent *)event {
    self.hovered = YES;
    self.needsDisplay = YES;
}

- (void)mouseExited:(NSEvent *)event {
    self.hovered = NO;
    self.needsDisplay = YES;
}

- (void)setEnabled:(BOOL)enabled {
    [super setEnabled:enabled];
    [self applyColors];
}

- (void)applyColors {
    if (self.image) {
        self.contentTintColor = self.enabled ? self.foregroundColor : self.disabledColor;
    }
    self.needsDisplay = YES;
}

- (void)drawRect:(NSRect)dirtyRect {
    if (self.enabled && self.hovered && self.hoverColor) {
        [self.hoverColor setFill];
        [[NSBezierPath bezierPathWithRoundedRect:NSInsetRect(self.bounds, 1, 1)
                                          xRadius:6
                                          yRadius:6] fill];
    }
    [super drawRect:dirtyRect];
}

@end

@interface MDVSegmentButton : MDVFlatButton
@property (nonatomic, assign) BOOL selectedStyle;
@property (nonatomic, strong) NSColor *selectedColor;
@property (nonatomic, strong) NSColor *selectedTextColor;
@end

@implementation MDVSegmentButton

- (void)setSelectedStyle:(BOOL)selectedStyle {
    if (_selectedStyle == selectedStyle) {
        return;
    }
    _selectedStyle = selectedStyle;
    [self applyColors];
}

- (void)applyColors {
    NSColor *color = self.enabled
        ? (self.selectedStyle ? self.selectedTextColor : self.foregroundColor)
        : self.disabledColor;
    NSFont *font = [NSFont systemFontOfSize:11
                                     weight:self.selectedStyle ? NSFontWeightSemibold
                                                               : NSFontWeightRegular];
    NSDictionary *attributes = @{
        NSForegroundColorAttributeName : color ?: NSColor.labelColor,
        NSFontAttributeName : font,
    };
    self.attributedTitle = [[NSAttributedString alloc] initWithString:self.title ?: @""
                                                           attributes:attributes];
    self.needsDisplay = YES;
}

- (void)drawRect:(NSRect)dirtyRect {
    NSColor *fill = nil;
    if (self.selectedStyle) {
        fill = self.selectedColor;
    } else if (self.enabled && self.hovered) {
        fill = self.hoverColor;
    }
    if (fill) {
        [fill setFill];
        [[NSBezierPath bezierPathWithRoundedRect:NSInsetRect(self.bounds, 1, 1)
                                          xRadius:5
                                          yRadius:5] fill];
    }
    [super drawRect:dirtyRect];
}

@end

/* ------------------------------------------------------------------------- *
 * Web view that accepts files dragged from Finder
 * ------------------------------------------------------------------------- */

@interface MDVWebView : WKWebView
@end

@implementation MDVWebView
// The web view fills the window under the title bar. AppKit reports the
// titlebar height as a safe-area inset, and WKWebView would otherwise push its
// whole page down by that amount, defeating the scroll-under effect.
- (NSEdgeInsets)safeAreaInsets {
    return NSEdgeInsetsZero;
}

- (instancetype)initWithFrame:(NSRect)frame configuration:(WKWebViewConfiguration *)configuration {
    self = [super initWithFrame:frame configuration:configuration];
    if (self) {
        [self registerForDraggedTypes:@[ NSPasteboardTypeFileURL ]];
        self.allowsMagnification = NO;
        self.allowsBackForwardNavigationGestures = NO;
    }
    return self;
}

- (NSDragOperation)draggingEntered:(id<NSDraggingInfo>)sender {
    NSArray<NSURL *> *urls = [sender.draggingPasteboard
        readObjectsForClasses:@[ NSURL.class ]
                     options:@{NSPasteboardURLReadingFileURLsOnlyKey : @YES}];
    return urls.count > 0 ? NSDragOperationCopy : NSDragOperationNone;
}

- (BOOL)performDragOperation:(id<NSDraggingInfo>)sender {
    NSArray<NSURL *> *urls = [sender.draggingPasteboard
        readObjectsForClasses:@[ NSURL.class ]
                     options:@{NSPasteboardURLReadingFileURLsOnlyKey : @YES}];
    BOOL handled = NO;
    for (NSURL *url in urls) {
        if (!url.isFileURL) {
            continue;
        }
        mdv_rust_open_uri(MDVActiveWinId(), url.absoluteString.UTF8String);
        handled = YES;
    }
    return handled;
}
@end

/* ------------------------------------------------------------------------- *
 * One document tab: a WKWebView plus its tab-strip item
 * ------------------------------------------------------------------------- */

@interface MDVTab : NSObject <WKNavigationDelegate, WKUIDelegate>
@property (nonatomic, assign) uint64_t winId;
@property (nonatomic, assign) uint64_t tabId;
@property (nonatomic, strong) MDVWebView *webView;
@property (nonatomic, strong) MDVScriptHandler *handler;
@property (nonatomic, copy) NSString *indexURI;
@property (nonatomic, assign) BOOL ready;
@property (nonatomic, assign) BOOL dirty;
@property (nonatomic, assign) BOOL pinned;
@property (nonatomic, copy) NSString *displayTitle;
@property (nonatomic, strong) NSView *tabItem;
@property (nonatomic, strong) NSLayoutConstraint *widthConstraint;
@property (nonatomic, strong) NSButton *tabButton;
@property (nonatomic, strong) NSButton *closeButton;
@property (nonatomic, strong) NSMenuItem *pinMenuItem;
@property (nonatomic, strong) dispatch_source_t watcher;
@property (nonatomic, strong) dispatch_block_t pendingCheck;
- (void)loadURI:(NSString *)uri;
- (void)evaluate:(NSString *)script request:(uint64_t)req returnString:(BOOL)returnString;
- (void)watchPath:(NSString *)path;
- (void)unwatch;
@end

/* ------------------------------------------------------------------------- *
 * Weak script-message handler (avoids WKUserContentController retain cycles)
 * ------------------------------------------------------------------------- */

@interface MDVScriptHandler : NSObject <WKScriptMessageHandler>
@property (nonatomic, weak) MDVTab *tab;
@end

@implementation MDVScriptHandler
- (void)userContentController:(WKUserContentController *)controller
      didReceiveScriptMessage:(WKScriptMessage *)message {
    MDVTab *tab = self.tab;
    if (!tab) {
        return;
    }
    // HTML previews are rendered in an iframe. A script-enabled preview must
    // never reach the native file/open bridge, so only the main frame may post
    // bridge messages.
    if (message.frameInfo && !message.frameInfo.mainFrame) {
        return;
    }
    id body = message.body;
    if (![NSJSONSerialization isValidJSONObject:body]) {
        return;
    }
    NSData *data = [NSJSONSerialization dataWithJSONObject:body options:0 error:NULL];
    if (!data) {
        return;
    }
    NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    mdv_rust_bridge(tab.winId, tab.tabId, json.UTF8String);
}
@end

@implementation MDVTab

- (instancetype)initWithWindow:(uint64_t)win tab:(uint64_t)tab indexURI:(NSString *)uri {
    self = [super init];
    if (!self) {
        return nil;
    }
    self.winId = win;
    self.tabId = tab;
    self.indexURI = uri ?: @"";
    self.displayTitle = @"Welcome";

    WKWebViewConfiguration *configuration = [[WKWebViewConfiguration alloc] init];
    configuration.websiteDataStore = [WKWebsiteDataStore defaultDataStore];
    WKUserContentController *controller = [[WKUserContentController alloc] init];
    if (gDebug) {
        fprintf(stderr, "mdview: creating tab %llu\n", (unsigned long long)tab);
    }
    self.handler = [[MDVScriptHandler alloc] init];
    self.handler.tab = self;
    [controller addScriptMessageHandler:self.handler name:@"bridge"];
    configuration.userContentController = controller;

    self.webView = [[MDVWebView alloc] initWithFrame:NSMakeRect(0, 0, 900, 700)
                                       configuration:configuration];
    self.webView.translatesAutoresizingMaskIntoConstraints = NO;
    self.webView.navigationDelegate = self;
    self.webView.UIDelegate = self;
    self.webView.hidden = YES;
    if (@available(macOS 12.0, *)) {
        self.webView.underPageBackgroundColor = MDVBackground(NO);
    }
    return self;
}

- (void)dealloc {
    [self unwatch];
}

- (void)loadURI:(NSString *)uri {
    self.indexURI = uri ?: @"";
    NSURL *url = [NSURL URLWithString:self.indexURI];
    if (gDebug) {
        fprintf(stderr, "mdview: loadURI %s\n", self.indexURI.UTF8String);
    }
    if (!url) {
        return;
    }
    // Documents may reference images and files next to them, so the UI needs
    // read access to the whole filesystem. Navigation away from the shell is
    // still intercepted by the navigation delegate below.
    NSURL *readRoot = [NSURL fileURLWithPath:@"/" isDirectory:YES];
    [self.webView loadFileURL:url allowingReadAccessToURL:readRoot];
}

- (void)evaluate:(NSString *)script request:(uint64_t)req returnString:(BOOL)returnString {
    [self.webView evaluateJavaScript:script
                   completionHandler:^(id result, NSError *error) {
                       if (error) {
                           if (gDebug) {
                               fprintf(stderr, "mdview: JS failed: %s\n", error.localizedDescription.UTF8String);
                           }
                           mdv_rust_js_result(req, NULL, 0);
                           return;
                       }
                       NSString *value = nil;
                       if ([result isKindOfClass:[NSString class]]) {
                           value = (NSString *)result;
                       } else if (returnString && result != nil && result != (id)[NSNull null]) {
                           value = [result description];
                       }
                       mdv_rust_js_result(req, value.UTF8String, 1);
                   }];
}

- (void)watchPath:(NSString *)path {
    [self unwatch];
    if (path.length == 0) {
        return;
    }
    int fd = open(path.fileSystemRepresentation, O_EVTONLY);
    if (fd < 0) {
        return;
    }
    dispatch_source_t source = dispatch_source_create(
        DISPATCH_SOURCE_TYPE_VNODE, (uintptr_t)fd,
        DISPATCH_VNODE_WRITE | DISPATCH_VNODE_EXTEND | DISPATCH_VNODE_DELETE |
            DISPATCH_VNODE_RENAME | DISPATCH_VNODE_ATTRIB,
        dispatch_get_main_queue());
    __weak MDVTab *weakSelf = self;
    dispatch_source_set_event_handler(source, ^{
        MDVTab *tab = weakSelf;
        if (!tab) {
            return;
        }
        if (tab.pendingCheck) {
            dispatch_block_cancel(tab.pendingCheck);
            tab.pendingCheck = nil;
        }
        uint64_t win = tab.winId;
        uint64_t identifier = tab.tabId;
        __weak MDVTab *innerWeak = tab;
        dispatch_block_t check = dispatch_block_create(DISPATCH_BLOCK_INHERIT_QOS_CLASS, ^{
            MDVTab *inner = innerWeak;
            if (!inner) {
                return;
            }
            inner.pendingCheck = nil;
            mdv_rust_file_changed(win, identifier);
        });
        tab.pendingCheck = check;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(350 * NSEC_PER_MSEC)),
                       dispatch_get_main_queue(), check);
    });
    dispatch_source_set_cancel_handler(source, ^{
        close(fd);
    });
    dispatch_resume(source);
    self.watcher = source;
}

- (void)unwatch {
    if (self.pendingCheck) {
        dispatch_block_cancel(self.pendingCheck);
        self.pendingCheck = nil;
    }
    if (self.watcher) {
        dispatch_source_cancel(self.watcher);
        self.watcher = nil;
    }
}

/* -- WKNavigationDelegate -------------------------------------------------- */

- (void)webView:(WKWebView *)webView
    decidePolicyForNavigationAction:(WKNavigationAction *)navigationAction
                    decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    NSURL *url = navigationAction.request.URL;
    NSString *absolute = url.absoluteString ?: @"";
    NSString *expected = self.indexURI ?: @"";

    if (absolute.length == 0) {
        decisionHandler(WKNavigationActionPolicyCancel);
        return;
    }
    // The script-enabled HTML preview loads its document through an iframe
    // srcdoc. That is a subframe navigation to about:srcdoc and must be allowed
    // or the preview stays blank.
    BOOL subframe = navigationAction.targetFrame != nil &&
                    !navigationAction.targetFrame.isMainFrame;
    if (subframe && ([absolute isEqualToString:@"about:srcdoc"] ||
                     [absolute isEqualToString:@"about:blank"])) {
        decisionHandler(WKNavigationActionPolicyAllow);
        return;
    }
    if ([absolute isEqualToString:expected]) {
        // Only the very first load of the UI shell is a real navigation.
        decisionHandler(self.ready ? WKNavigationActionPolicyCancel : WKNavigationActionPolicyAllow);
        return;
    }
    if (expected.length > 0 && [absolute hasPrefix:[expected stringByAppendingString:@"#"]]) {
        decisionHandler(WKNavigationActionPolicyAllow);
        return;
    }

    decisionHandler(WKNavigationActionPolicyCancel);
    mdv_rust_open_uri(MDVActiveWinId(), absolute.UTF8String);
}

- (WKWebView *)webView:(WKWebView *)webView
    createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
               forNavigationAction:(WKNavigationAction *)navigationAction
                    windowFeatures:(WKWindowFeatures *)windowFeatures {
    NSURL *url = navigationAction.request.URL;
    if (url) {
        mdv_rust_open_uri(MDVActiveWinId(), url.absoluteString.UTF8String);
    }
    return nil;
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    NSString *current = webView.URL.absoluteString ?: @"";
    NSString *normalizedCurrent = [webView.URL.URLByStandardizingPath absoluteString] ?: current;
    NSString *normalizedIndex = [[NSURL URLWithString:self.indexURI].URLByStandardizingPath absoluteString]
        ?: self.indexURI;
    BOOL matches = [current isEqualToString:self.indexURI] ||
                   [normalizedCurrent isEqualToString:normalizedIndex];
    if (gDebug) {
        fprintf(stderr, "mdview: didFinishNavigation %s (expected %s)\n", current.UTF8String,
                self.indexURI.UTF8String);
    }
    if (!matches || self.ready) {
        return;
    }
    self.ready = YES;
    mdv_rust_tab_ready(self.winId, self.tabId);
}

- (void)webView:(WKWebView *)webView
    didFailProvisionalNavigation:(WKNavigation *)navigation
                       withError:(NSError *)error {
    [self reportLoadFailure:error];
}

- (void)webView:(WKWebView *)webView didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    if (self.ready) {
        return;
    }
    [self reportLoadFailure:error];
}

- (void)reportLoadFailure:(NSError *)error {
    NSURL *failingURL = error.userInfo[NSURLErrorFailingURLErrorKey];
    NSString *failing = failingURL.absoluteString ?: self.indexURI;
    if (gDebug) {
        fprintf(stderr, "mdview: load failure %s: %s\n", failing.UTF8String,
                error.localizedDescription.UTF8String);
    }
    if (failing.length == 0 || ![failing hasPrefix:@"file:"]) {
        return;
    }
    NSString *message = [NSString stringWithFormat:@"%@\n\n%@", failing,
                                                   error.localizedDescription ?: MDVTr(@"Could not load the interface")];
    mdv_rust_tab_failed(self.winId, self.tabId, message.UTF8String);
}

/* -- WKUIDelegate ---------------------------------------------------------- */

- (void)webView:(WKWebView *)webView
    runJavaScriptAlertPanelWithMessage:(NSString *)message
                      initiatedByFrame:(WKFrameInfo *)frame
                     completionHandler:(void (^)(void))completionHandler {
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = message;
    [alert addButtonWithTitle:MDVTr(@"OK")];
    [alert beginSheetModalForWindow:webView.window
                  completionHandler:^(NSModalResponse response) {
                      (void)response;
                      completionHandler();
                  }];
}

- (void)webView:(WKWebView *)webView
    requestMediaCapturePermissionForOrigin:(WKSecurityOrigin *)origin
                          initiatedByFrame:(WKFrameInfo *)frame
                                       type:(WKMediaCaptureType)type
                            decisionHandler:(void (^)(WKPermissionDecision))decisionHandler
    API_AVAILABLE(macos(12.0)) {
    // Voice notes are recorded by the app's own local page. Only grant the
    // microphone to that main frame; previews and remote content stay denied.
    BOOL mainFrame = frame.isMainFrame;
    BOOL microphone = type == WKMediaCaptureTypeMicrophone;
    BOOL localOrigin = origin != nil &&
        ([origin.protocol isEqualToString:@"file"] ||
         [origin.host isEqualToString:@"127.0.0.1"] ||
         [origin.host isEqualToString:@"localhost"]);
    decisionHandler(mainFrame && microphone && localOrigin
                        ? WKPermissionDecisionGrant
                        : WKPermissionDecisionDeny);
}

@end

/* ------------------------------------------------------------------------- *
 * Window: header + content area (the legacy tab strip stays hidden)
 * ------------------------------------------------------------------------- */

@interface MDVWindow : NSObject <NSWindowDelegate>
@property (nonatomic, assign) uint64_t winId;
@property (nonatomic, strong) NSWindow *window;
@property (nonatomic, strong) NSView *root;
@property (nonatomic, strong) MDVBackgroundView *header;
@property (nonatomic, strong) NSLayoutConstraint *headerTopConstraint;
@property (nonatomic, strong) NSLayoutConstraint *leadingConstraint;
@property (nonatomic, strong) MDVBackgroundView *tabBar;
@property (nonatomic, strong) NSStackView *tabStack;
@property (nonatomic, strong) NSView *content;
@property (nonatomic, strong) MDVFlatButton *addTabButton;
@property (nonatomic, strong) MDVFlatButton *openButton;
@property (nonatomic, strong) MDVFlatButton *saveButton;
@property (nonatomic, strong) MDVFlatButton *themeButton;
@property (nonatomic, strong) NSView *modeGroup;
@property (nonatomic, strong) NSMutableArray<MDVSegmentButton *> *modeButtons;
@property (nonatomic, strong) NSMutableDictionary<NSNumber *, MDVTab *> *tabs;
@property (nonatomic, strong) NSMutableArray<NSNumber *> *tabOrder;
@property (nonatomic, assign) uint64_t activeTab;
@property (nonatomic, assign) uint64_t draggingTabId;
@property (nonatomic, assign) BOOL forceClose;
@property (nonatomic, assign) BOOL dark;
@property (nonatomic, assign) BOOL hasDoc;
@property (nonatomic, assign) BOOL hasPath;
@property (nonatomic, assign) BOOL saveEnabled;
- (instancetype)initWithId:(uint64_t)win;
- (void)addTabWithId:(uint64_t)tab indexURI:(NSString *)uri;
- (void)removeTabWithId:(uint64_t)tab;
- (void)selectTabWithId:(uint64_t)tab;
- (void)reorderTabWithId:(uint64_t)tab index:(NSUInteger)index;
- (void)setPinned:(BOOL)pinned forTab:(uint64_t)tab;
- (void)tabPanGesture:(NSPanGestureRecognizer *)gesture;
- (NSInteger)dropIndexForPointX:(CGFloat)x sourceIndex:(NSInteger)sourceIndex;
- (void)tabPinMenuClicked:(NSMenuItem *)sender;
- (void)applyTheme:(NSString *)theme;
- (void)syncMode:(NSString *)mode;
@end

@implementation MDVWindow

- (instancetype)initWithId:(uint64_t)win {
    self = [super init];
    if (!self) {
        return nil;
    }
    self.winId = win;
    self.tabs = [NSMutableDictionary dictionary];
    self.tabOrder = [NSMutableArray array];
    self.dark = mdv_system_is_dark() != 0;

    NSRect frame = NSMakeRect(0, 0, 1180, 800);
    NSWindowStyleMask mask = NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                             NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable |
                             NSWindowStyleMaskFullSizeContentView;
    self.window = [[NSWindow alloc] initWithContentRect:frame
                                              styleMask:mask
                                                backing:NSBackingStoreBuffered
                                                  defer:NO];
    self.window.title = @"ESP";
    self.window.titleVisibility = NSWindowTitleHidden;
    self.window.titlebarAppearsTransparent = YES;
    if (@available(macOS 11.0, *)) {
        self.window.titlebarSeparatorStyle = NSTitlebarSeparatorStyleNone;
    }
    self.window.minSize = NSMakeSize(620, 460);
    self.window.delegate = self;
    self.window.releasedWhenClosed = NO;
    self.window.backgroundColor = MDVBackground(self.dark);
    [self.window center];

    self.root = [[NSView alloc] initWithFrame:frame];
    self.window.contentView = self.root;

    self.header = [[MDVBackgroundView alloc] initWithFrame:NSZeroRect];
    self.header.translatesAutoresizingMaskIntoConstraints = NO;
    self.header.fillColor = MDVBackground(self.dark);
    self.header.fadesOut = YES;

    self.tabBar = [[MDVBackgroundView alloc] initWithFrame:NSZeroRect];
    self.tabBar.translatesAutoresizingMaskIntoConstraints = NO;
    self.tabBar.fillColor = MDVBackground(self.dark);
    self.tabBar.hidden = YES;

    self.tabStack = [[NSStackView alloc] initWithFrame:NSZeroRect];
    self.tabStack.translatesAutoresizingMaskIntoConstraints = NO;
    self.tabStack.orientation = NSUserInterfaceLayoutOrientationHorizontal;
    self.tabStack.distribution = NSStackViewDistributionGravityAreas;
    self.tabStack.spacing = 4;
    [self.tabBar addSubview:self.tabStack];

    self.content = [[NSView alloc] initWithFrame:NSZeroRect];
    self.content.translatesAutoresizingMaskIntoConstraints = NO;
    [self.root addSubview:self.content];

    // Chrome is an overlay: the web view fills the window and its content
    // scrolls underneath the fading title bar.
    [self.root addSubview:self.tabBar];
    [self.root addSubview:self.header];
    // The shared web UI draws the header and workspace on every platform; the
    // native tab strip is kept hidden now that the whole window is one view.
    self.header.hidden = YES;
    self.tabBar.hidden = YES;

    self.addTabButton = [self makeIconButton:@"plus"
                                    tooltip:@"New file (⌘T)"
                                     action:@selector(newTabClicked:)];
    self.openButton = [self makeIconButton:@"folder"
                                   tooltip:@"Open file (⌘O)"
                                    action:@selector(openClicked:)];
    self.saveButton = [self makeIconButton:@"square.and.arrow.down"
                                   tooltip:@"Save (⌘S)"
                                    action:@selector(saveClicked:)];
    self.saveButton.enabled = NO;
    [self.header addSubview:self.addTabButton];
    [self.header addSubview:self.openButton];
    [self.header addSubview:self.saveButton];

    self.modeGroup = [[NSView alloc] initWithFrame:NSZeroRect];
    self.modeGroup.translatesAutoresizingMaskIntoConstraints = NO;
    self.modeGroup.wantsLayer = YES;
    self.modeGroup.layer.cornerRadius = 7;
    [self.header addSubview:self.modeGroup];

    NSStackView *modeStack = [[NSStackView alloc] initWithFrame:NSZeroRect];
    modeStack.translatesAutoresizingMaskIntoConstraints = NO;
    modeStack.orientation = NSUserInterfaceLayoutOrientationHorizontal;
    modeStack.spacing = 0;
    [self.modeGroup addSubview:modeStack];

    self.modeButtons = [NSMutableArray array];
    NSArray<NSString *> *modeLabels = @[ @"Edit", @"Split", @"Preview" ];
    for (NSUInteger index = 0; index < modeLabels.count; index++) {
        MDVSegmentButton *button = [[MDVSegmentButton alloc] initWithFrame:NSZeroRect];
        button.translatesAutoresizingMaskIntoConstraints = NO;
        button.title = modeLabels[index];
        button.tag = (NSInteger)index;
        button.target = self;
        button.action = @selector(modeButtonClicked:);
        button.toolTip = modeLabels[index];
        [NSLayoutConstraint activateConstraints:@[
            [button.widthAnchor constraintEqualToConstant:52],
            [button.heightAnchor constraintEqualToConstant:20],
        ]];
        [modeStack addArrangedSubview:button];
        [self.modeButtons addObject:button];
    }

    [NSLayoutConstraint activateConstraints:@[
        [self.modeGroup.widthAnchor constraintEqualToConstant:160],
        [self.modeGroup.heightAnchor constraintEqualToConstant:24],
        [modeStack.leadingAnchor constraintEqualToAnchor:self.modeGroup.leadingAnchor constant:2],
        [modeStack.trailingAnchor constraintEqualToAnchor:self.modeGroup.trailingAnchor constant:-2],
        [modeStack.topAnchor constraintEqualToAnchor:self.modeGroup.topAnchor constant:2],
        [modeStack.bottomAnchor constraintEqualToAnchor:self.modeGroup.bottomAnchor constant:-2],
    ]];

    self.themeButton = [self makeIconButton:@"moon"
                                    tooltip:@"Toggle light / dark theme (⇧⌘D)"
                                     action:@selector(themeClicked:)];
    [self.header addSubview:self.themeButton];

    self.headerTopConstraint = [self.header.topAnchor constraintEqualToAnchor:self.root.topAnchor];
    self.leadingConstraint =
        [self.addTabButton.leadingAnchor constraintEqualToAnchor:self.header.leadingAnchor
                                                       constant:MDV_TRAFFIC_INSET];
    [NSLayoutConstraint activateConstraints:@[
        self.headerTopConstraint,
        [self.header.leadingAnchor constraintEqualToAnchor:self.root.leadingAnchor],
        [self.header.trailingAnchor constraintEqualToAnchor:self.root.trailingAnchor],
        [self.header.heightAnchor constraintEqualToConstant:MDV_HEADER_HEIGHT],

        [self.tabBar.topAnchor constraintEqualToAnchor:self.root.topAnchor],
        [self.tabBar.leadingAnchor constraintEqualToAnchor:self.root.leadingAnchor],
        [self.tabBar.trailingAnchor constraintEqualToAnchor:self.root.trailingAnchor],
        [self.tabBar.heightAnchor constraintEqualToConstant:MDV_TAB_BAR_HEIGHT],

        [self.content.topAnchor constraintEqualToAnchor:self.root.topAnchor],
        [self.content.leadingAnchor constraintEqualToAnchor:self.root.leadingAnchor],
        [self.content.trailingAnchor constraintEqualToAnchor:self.root.trailingAnchor],
        [self.content.bottomAnchor constraintEqualToAnchor:self.root.bottomAnchor],

        self.leadingConstraint,
        [self.addTabButton.centerYAnchor constraintEqualToAnchor:self.header.centerYAnchor],
        [self.openButton.leadingAnchor constraintEqualToAnchor:self.addTabButton.trailingAnchor constant:2],
        [self.openButton.centerYAnchor constraintEqualToAnchor:self.header.centerYAnchor],
        [self.saveButton.leadingAnchor constraintEqualToAnchor:self.openButton.trailingAnchor constant:2],
        [self.saveButton.centerYAnchor constraintEqualToAnchor:self.header.centerYAnchor],
        [self.modeGroup.centerXAnchor constraintEqualToAnchor:self.header.centerXAnchor],
        [self.modeGroup.centerYAnchor constraintEqualToAnchor:self.header.centerYAnchor],
        [self.themeButton.trailingAnchor constraintEqualToAnchor:self.header.trailingAnchor constant:-12],
        [self.themeButton.centerYAnchor constraintEqualToAnchor:self.header.centerYAnchor],

        [self.tabStack.leadingAnchor constraintEqualToAnchor:self.tabBar.leadingAnchor
                                                    constant:MDV_TRAFFIC_INSET],
        [self.tabStack.trailingAnchor constraintEqualToAnchor:self.tabBar.trailingAnchor constant:-8],
        [self.tabStack.topAnchor constraintEqualToAnchor:self.tabBar.topAnchor constant:3],
        [self.tabStack.bottomAnchor constraintEqualToAnchor:self.tabBar.bottomAnchor constant:-3],
    ]];

    [self applyTheme:(self.dark ? @"dark" : @"light")];
    return self;
}

- (NSImage *)symbolImage:(NSString *)name pointSize:(CGFloat)size {
    NSImage *image = nil;
    if (@available(macOS 11.0, *)) {
        image = [NSImage imageWithSystemSymbolName:name accessibilityDescription:name];
        NSImageSymbolConfiguration *configuration =
            [NSImageSymbolConfiguration configurationWithPointSize:size weight:NSFontWeightMedium];
        image = [image imageWithSymbolConfiguration:configuration];
    }
    return image;
}

- (MDVFlatButton *)makeIconButton:(NSString *)symbol
                          tooltip:(NSString *)tooltip
                           action:(SEL)action {
    MDVFlatButton *button = [[MDVFlatButton alloc] initWithFrame:NSZeroRect];
    button.translatesAutoresizingMaskIntoConstraints = NO;
    button.image = [self symbolImage:symbol pointSize:15];
    button.toolTip = tooltip;
    button.target = self;
    button.action = action;
    NSRange shortcut = [tooltip rangeOfString:@" ("];
    button.accessibilityLabel =
        shortcut.location == NSNotFound ? tooltip : [tooltip substringToIndex:shortcut.location];
    [NSLayoutConstraint activateConstraints:@[
        [button.widthAnchor constraintEqualToConstant:26],
        [button.heightAnchor constraintEqualToConstant:26],
    ]];
    return button;
}

- (NSImage *)themeSymbol:(BOOL)dark {
    NSImage *image = [self symbolImage:(dark ? @"sun.max" : @"moon") pointSize:15];
    if (!image) {
        image = [NSImage imageNamed:NSImageNameActionTemplate];
    }
    return image;
}

- (void)openClicked:(id)sender {
    mdv_rust_command(self.winId, 0, MDV_CMD_OPEN);
}

- (void)newTabClicked:(id)sender {
    mdv_rust_command(self.winId, 0, MDV_CMD_NEW_TAB);
}

- (void)saveClicked:(id)sender {
    mdv_rust_command(self.winId, 0, MDV_CMD_SAVE);
}

- (void)themeClicked:(id)sender {
    mdv_rust_command(self.winId, 0, MDV_CMD_TOGGLE_THEME);
}

- (void)modeButtonClicked:(MDVSegmentButton *)sender {
    int command = MDV_CMD_MODE_SPLIT;
    if (sender.tag == 0) {
        command = MDV_CMD_MODE_EDIT;
    } else if (sender.tag == 2) {
        command = MDV_CMD_MODE_PREVIEW;
    }
    mdv_rust_command(self.winId, 0, command);
}

- (void)tabClicked:(NSButton *)sender {
    mdv_rust_command(self.winId, (uint64_t)sender.tag, MDV_CMD_SELECT_TAB);
}

- (void)tabCloseClicked:(NSButton *)sender {
    mdv_rust_command(self.winId, (uint64_t)sender.tag, MDV_CMD_CLOSE_TAB);
}

- (void)tabPinMenuClicked:(NSMenuItem *)sender {
    id represented = sender.representedObject;
    if (![represented isKindOfClass:[NSNumber class]]) {
        return;
    }
    uint64_t tabId = [represented unsignedLongLongValue];
    MDVTab *tab = self.tabs[@(tabId)];
    if (!tab) {
        return;
    }
    mdv_rust_tab_set_pinned(self.winId, tabId, tab.pinned ? 0 : 1);
}

- (void)tabPanGesture:(NSPanGestureRecognizer *)gesture {
    if (gesture.state == NSGestureRecognizerStateBegan) {
        MDVTab *found = nil;
        for (NSNumber *key in self.tabOrder) {
            MDVTab *candidate = self.tabs[key];
            if (candidate.tabButton == gesture.view || candidate.tabItem == gesture.view) {
                found = candidate;
                break;
            }
        }
        if (!found) {
            return;
        }
        self.draggingTabId = found.tabId;
        found.tabItem.alphaValue = 0.55;
        return;
    }
    if (self.draggingTabId == 0) {
        return;
    }
    uint64_t dragged = self.draggingTabId;
    MDVTab *tab = self.tabs[@(dragged)];
    if (gesture.state == NSGestureRecognizerStateChanged) {
        return;
    }
    self.draggingTabId = 0;
    if (tab && tab.tabItem) {
        tab.tabItem.alphaValue = 1.0;
    }
    if (gesture.state != NSGestureRecognizerStateEnded || !tab) {
        return;
    }
    NSUInteger source = [self.tabOrder indexOfObject:@(dragged)];
    if (source == NSNotFound) {
        return;
    }
    NSPoint point = [gesture locationInView:self.tabBar];
    NSInteger target = [self dropIndexForPointX:point.x sourceIndex:(NSInteger)source];
    if (target >= 0 && (NSUInteger)target != source) {
        mdv_rust_tab_move(self.winId, dragged, (uint32_t)target);
    }
}

- (NSInteger)dropIndexForPointX:(CGFloat)x sourceIndex:(NSInteger)sourceIndex {
    NSUInteger boundary = 0;
    for (NSNumber *key in self.tabOrder) {
        MDVTab *tab = self.tabs[key];
        if (!tab || !tab.tabItem) {
            boundary++;
            continue;
        }
        NSRect frame = [tab.tabItem convertRect:tab.tabItem.bounds toView:self.tabBar];
        if (x < NSMidX(frame)) {
            break;
        }
        boundary++;
    }
    NSInteger finalIndex =
        ((NSInteger)boundary > sourceIndex) ? (NSInteger)boundary - 1 : (NSInteger)boundary;
    NSInteger maxIndex = (NSInteger)self.tabOrder.count - 1;
    if (finalIndex < 0) {
        finalIndex = 0;
    }
    if (finalIndex > maxIndex) {
        finalIndex = maxIndex;
    }
    return finalIndex;
}

- (void)addTabWithId:(uint64_t)tabId indexURI:(NSString *)uri {
    MDVTab *tab = [[MDVTab alloc] initWithWindow:self.winId tab:tabId indexURI:uri];
    [self.tabs setObject:tab forKey:@(tabId)];
    [self.tabOrder addObject:@(tabId)];

    [self.content addSubview:tab.webView];
    [NSLayoutConstraint activateConstraints:@[
        [tab.webView.leadingAnchor constraintEqualToAnchor:self.content.leadingAnchor],
        [tab.webView.trailingAnchor constraintEqualToAnchor:self.content.trailingAnchor],
        [tab.webView.topAnchor constraintEqualToAnchor:self.content.topAnchor],
        [tab.webView.bottomAnchor constraintEqualToAnchor:self.content.bottomAnchor],
    ]];

    NSView *item = [[NSView alloc] initWithFrame:NSZeroRect];
    item.wantsLayer = YES;
    item.layer.cornerRadius = 6;
    tab.tabItem = item;
    tab.widthConstraint =
        [item.widthAnchor constraintEqualToConstant:MDVTabWidthFor(@"Welcome", NO)];
    tab.widthConstraint.active = YES;

    NSButton *title = [NSButton buttonWithTitle:@"" target:self action:@selector(tabClicked:)];
    title.bordered = NO;
    title.alignment = NSTextAlignmentLeft;
    title.cell.lineBreakMode = NSLineBreakByTruncatingTail;
    title.tag = (NSInteger)tabId;
    title.translatesAutoresizingMaskIntoConstraints = NO;
    tab.tabButton = title;
    NSPanGestureRecognizer *pan = [[NSPanGestureRecognizer alloc] initWithTarget:self
                                                                          action:@selector(tabPanGesture:)];
    [title addGestureRecognizer:pan];

    NSButton *close = [NSButton buttonWithTitle:@"✕" target:self action:@selector(tabCloseClicked:)];
    close.bordered = NO;
    close.tag = (NSInteger)tabId;
    close.accessibilityLabel = @"Close tab";
    close.translatesAutoresizingMaskIntoConstraints = NO;
    tab.closeButton = close;

    NSMenu *menu = [[NSMenu alloc] initWithTitle:@""];
    [menu setAutoenablesItems:NO];
    NSMenuItem *pinItem = [[NSMenuItem alloc] initWithTitle:@"Pin Tab"
                                                     action:@selector(tabPinMenuClicked:)
                                              keyEquivalent:@""];
    pinItem.target = self;
    pinItem.representedObject = @(tabId);
    pinItem.enabled = YES;
    [menu addItem:pinItem];
    tab.pinMenuItem = pinItem;
    item.menu = menu;
    title.menu = menu;
    close.menu = menu;

    [item addSubview:title];
    [item addSubview:close];
    [NSLayoutConstraint activateConstraints:@[
        [title.leadingAnchor constraintEqualToAnchor:item.leadingAnchor constant:8],
        [title.centerYAnchor constraintEqualToAnchor:item.centerYAnchor],
        [title.trailingAnchor constraintLessThanOrEqualToAnchor:close.leadingAnchor constant:-2],
        [close.trailingAnchor constraintEqualToAnchor:item.trailingAnchor constant:-4],
        [close.centerYAnchor constraintEqualToAnchor:item.centerYAnchor],
        [close.widthAnchor constraintEqualToConstant:16],
    ]];

    [self.tabStack addArrangedSubview:item];
    [self updateTabWidths];
    [self applyTabStyles];
    [self updateTabBarVisibility];
}

- (void)removeTabWithId:(uint64_t)tabId {
    MDVTab *tab = self.tabs[@(tabId)];
    if (!tab) {
        return;
    }
    [tab unwatch];
    [tab.webView removeFromSuperview];
    [tab.tabItem removeFromSuperview];
    [self.tabs removeObjectForKey:@(tabId)];
    [self.tabOrder removeObject:@(tabId)];
    [self updateTabWidths];
    [self applyTabStyles];
    [self updateTabBarVisibility];
}

- (void)selectTabWithId:(uint64_t)tabId {
    self.activeTab = tabId;
    for (NSNumber *key in self.tabs) {
        MDVTab *tab = self.tabs[key];
        tab.webView.hidden = tab.tabId != tabId;
    }
    [self applyTabStyles];
}

- (void)reorderTabWithId:(uint64_t)tabId index:(NSUInteger)index {
    NSNumber *key = @(tabId);
    MDVTab *tab = self.tabs[key];
    if (!tab) {
        return;
    }
    NSUInteger current = [self.tabOrder indexOfObject:key];
    if (current == NSNotFound) {
        return;
    }
    NSUInteger clamped = MIN(index, self.tabOrder.count - 1);
    if (current == clamped) {
        return;
    }
    [self.tabOrder removeObjectAtIndex:current];
    [self.tabOrder insertObject:key atIndex:clamped];
    [self.tabStack removeArrangedSubview:tab.tabItem];
    [tab.tabItem removeFromSuperview];
    [self.tabStack insertArrangedSubview:tab.tabItem atIndex:clamped];
    [self updateTabWidths];
    [self applyTabStyles];
}

- (void)setPinned:(BOOL)pinned forTab:(uint64_t)tabId {
    MDVTab *tab = self.tabs[@(tabId)];
    if (!tab) {
        return;
    }
    tab.pinned = pinned;
    tab.pinMenuItem.title = pinned ? @"Unpin Tab" : @"Pin Tab";
    [self updateTabWidths];
    [self applyTabStyles];
}

- (void)updateTabBarVisibility {
    // The page-drawn header owns the tabs and controls; keep the AppKit
    // overlay hidden so the shared UI is the only chrome.
    self.tabBar.hidden = YES;
    self.header.hidden = YES;
    self.headerTopConstraint.constant = 0;
    self.leadingConstraint.constant = MDV_TRAFFIC_INSET;
    [self.header setNeedsDisplay:YES];
}

- (void)updateTabWidths {
    NSInteger count = (NSInteger)self.tabOrder.count;
    if (count == 0) {
        return;
    }
    CGFloat available = self.tabBar.bounds.size.width;
    if (available < 2) {
        available = self.window.contentView.bounds.size.width;
    }
    available -= MDV_TRAFFIC_INSET + 8;
    if (available < 2) {
        return;
    }

    CGFloat spacing = 4;
    CGFloat natural = 0;
    for (NSNumber *key in self.tabOrder) {
        MDVTab *tab = self.tabs[key];
        natural += MDVTabWidthFor(tab.displayTitle, tab.pinned) +
                   (tab.dirty ? 10.0 : 0.0) + (tab.pinned ? 14.0 : 0.0) + spacing;
    }
    natural -= spacing;

    BOOL compact = natural <= available;
    self.tabStack.distribution =
        compact ? NSStackViewDistributionGravityAreas : NSStackViewDistributionFillEqually;
    CGFloat equalWidth = floor((available - spacing * (CGFloat)(count - 1)) / (CGFloat)count);
    for (NSNumber *key in self.tabOrder) {
        MDVTab *tab = self.tabs[key];
        if (!tab.widthConstraint) {
            continue;
        }
        CGFloat naturalWidth = MDVTabWidthFor(tab.displayTitle, tab.pinned) +
                               (tab.dirty ? 10.0 : 0.0) +
                               (tab.pinned ? 14.0 : 0.0);
        tab.widthConstraint.constant = compact ? naturalWidth : MAX(equalWidth, 42.0);
    }
}

- (void)applyTabStyles {
    NSColor *foreground = MDVForeground(self.dark);
    NSColor *muted = MDVMuted(self.dark);
    NSColor *group = MDVGroup(self.dark);
    NSFont *regular = [NSFont systemFontOfSize:12 weight:NSFontWeightRegular];
    NSFont *medium = [NSFont systemFontOfSize:12 weight:NSFontWeightMedium];

    for (NSNumber *key in self.tabOrder) {
        MDVTab *tab = self.tabs[key];
        if (!tab) {
            continue;
        }
        BOOL selected = tab.tabId == self.activeTab;
        tab.tabItem.layer.backgroundColor = selected ? group.CGColor : NSColor.clearColor.CGColor;
        NSDictionary *titleAttrs = @{
            NSForegroundColorAttributeName : selected ? foreground : muted,
            NSFontAttributeName : selected ? medium : regular,
        };
        NSString *title = tab.displayTitle ?: @"Untitled";
        if (tab.pinned) {
            title = [@"📌 " stringByAppendingString:title];
        }
        if (tab.dirty) {
            title = [@"• " stringByAppendingString:title];
        }
        tab.tabButton.attributedTitle =
            [[NSAttributedString alloc] initWithString:title attributes:titleAttrs];
        NSDictionary *closeAttrs = @{
            NSForegroundColorAttributeName : muted,
            NSFontAttributeName : [NSFont systemFontOfSize:11 weight:NSFontWeightMedium],
        };
        tab.closeButton.attributedTitle =
            [[NSAttributedString alloc] initWithString:@"✕" attributes:closeAttrs];
        tab.closeButton.hidden = tab.pinned || self.tabOrder.count <= 1;
        tab.pinMenuItem.title = tab.pinned ? @"Unpin Tab" : @"Pin Tab";
    }
}

- (void)applyTheme:(NSString *)theme {
    if (gDebug) {
        fprintf(stderr, "mdview: native theme -> %s\n", theme.UTF8String);
    }
    self.dark = [theme isEqualToString:@"dark"];
    NSAppearanceName appearance = self.dark ? NSAppearanceNameDarkAqua : NSAppearanceNameAqua;
    self.window.appearance = [NSAppearance appearanceNamed:appearance];
    self.window.backgroundColor = MDVBackground(self.dark);
    self.header.fillColor = MDVBackground(self.dark);
    self.tabBar.fillColor = MDVBackground(self.dark);

    NSColor *foreground = MDVForeground(self.dark);
    NSColor *muted = MDVMuted(self.dark);
    NSColor *hover = MDVHover(self.dark);
    NSColor *disabled = MDVDisabled(foreground);
    self.modeGroup.layer.backgroundColor = MDVGroup(self.dark).CGColor;
    for (MDVSegmentButton *button in self.modeButtons) {
        button.foregroundColor = muted;
        button.selectedTextColor = foreground;
        button.hoverColor = hover;
        button.selectedColor = MDVSelected(self.dark);
        button.disabledColor = disabled;
        [button applyColors];
    }
    for (MDVFlatButton *button in @[ self.addTabButton, self.openButton, self.saveButton, self.themeButton ]) {
        button.foregroundColor = foreground;
        button.hoverColor = hover;
        button.disabledColor = disabled;
        [button applyColors];
    }
    self.themeButton.image = [self themeSymbol:self.dark];
    self.themeButton.toolTip = self.dark ? @"Switch to light theme (⇧⌘D)" : @"Switch to dark theme (⇧⌘D)";
    for (NSNumber *key in self.tabs) {
        MDVTab *tab = self.tabs[key];
        if (@available(macOS 12.0, *)) {
            tab.webView.underPageBackgroundColor = MDVBackground(self.dark);
        }
    }
    [self applyTabStyles];
}

- (void)syncMode:(NSString *)mode {
    NSInteger index = 1;
    if ([mode isEqualToString:@"edit"]) {
        index = 0;
    } else if ([mode isEqualToString:@"preview"]) {
        index = 2;
    }
    for (NSUInteger position = 0; position < self.modeButtons.count; position++) {
        self.modeButtons[position].selectedStyle = (NSInteger)position == index;
    }
    for (MDVSegmentButton *button in self.modeButtons) {
        button.enabled = self.hasDoc;
    }
}

- (void)setDocState:(BOOL)hasDoc hasPath:(BOOL)hasPath dirty:(BOOL)dirty {
    self.hasDoc = hasDoc;
    self.hasPath = hasPath;
    self.saveEnabled = hasDoc;
    self.saveButton.enabled = hasDoc;
    for (MDVSegmentButton *button in self.modeButtons) {
        button.enabled = hasDoc;
    }
    self.window.documentEdited = dirty;
}

/* -- NSWindowDelegate ------------------------------------------------------ */

- (void)windowDidResize:(NSNotification *)notification {
    [self updateTabWidths];
}

- (BOOL)windowShouldClose:(NSWindow *)sender {
    if (self.forceClose) {
        return YES;
    }
    mdv_rust_window_should_close(self.winId);
    return NO;
}

- (void)windowWillClose:(NSNotification *)notification {
    mdv_rust_window_closed(self.winId);
    if (gWindows) {
        [gWindows removeObjectForKey:@(self.winId)];
    }
}

@end

/* ------------------------------------------------------------------------- *
 * Global registry
 * ------------------------------------------------------------------------- */

static MDVAppDelegate *gDelegate;

static MDVWindow *MDVWindowFor(uint64_t win) {
    return gWindows[@(win)];
}

/* Menu commands and Finder open events target the key window. The old
   single-window build always used window 1; now every window is independent. */
static MDVWindow *MDVActiveWindow(void) {
    if (!gWindows) {
        return nil;
    }
    NSWindow *key = NSApp.keyWindow ?: NSApp.mainWindow;
    if (key) {
        for (NSNumber *identifier in gWindows) {
            MDVWindow *window = gWindows[identifier];
            if (window.window == key) {
                return window;
            }
        }
    }
    for (NSNumber *identifier in gWindows) {
        return gWindows[identifier];
    }
    return nil;
}

static uint64_t MDVActiveWinId(void) {
    MDVWindow *window = MDVActiveWindow();
    return window ? window.winId : 0;
}

/* ------------------------------------------------------------------------- *
 * Application delegate: menus and lifecycle
 * ------------------------------------------------------------------------- */

@interface MDVAppDelegate : NSObject <NSApplicationDelegate, NSMenuItemValidation>
@property (nonatomic, strong) NSMutableArray<NSURL *> *pendingURLs;
@property (nonatomic, assign) BOOL launched;
@property (nonatomic, assign) NSInteger lastSystemDark;
@property (nonatomic, strong) dispatch_source_t appearanceTimer;
- (void)buildMenu;
@end

@implementation MDVAppDelegate

- (instancetype)init {
    self = [super init];
    if (self) {
        _pendingURLs = [NSMutableArray array];
    }
    return self;
}

- (NSMenuItem *)addRustItem:(NSMenu *)menu
                      title:(NSString *)title
                        key:(NSString *)key
                        tag:(int)tag {
    return [self addRustItem:menu title:title key:key tag:tag modifiers:NSEventModifierFlagCommand];
}

- (NSMenuItem *)addRustItem:(NSMenu *)menu
                      title:(NSString *)title
                        key:(NSString *)key
                        tag:(int)tag
                  modifiers:(NSEventModifierFlags)modifiers {
    NSMenuItem *item = [menu addItemWithTitle:MDVTr(title)
                                       action:@selector(rustCommand:)
                                keyEquivalent:key ?: @""];
    item.target = self;
    item.tag = tag;
    if (key.length > 0) {
        item.keyEquivalentModifierMask = modifiers;
    }
    return item;
}

- (void)buildMenu {
    NSMenu *mainMenu = [[NSMenu alloc] init];

    NSMenuItem *appItem = [[NSMenuItem alloc] init];
    [mainMenu addItem:appItem];
    NSMenu *appMenu = [[NSMenu alloc] init];
    appItem.submenu = appMenu;
    [self addRustItem:appMenu title:@"About ESP" key:@"" tag:MDV_CMD_ABOUT];
    [self addRustItem:appMenu title:@"Settings…" key:@"," tag:MDV_CMD_SETTINGS];
    [appMenu addItem:[NSMenuItem separatorItem]];
    NSMenuItem *servicesItem = [[NSMenuItem alloc] initWithTitle:MDVTr(@"Services") action:nil keyEquivalent:@""];
    NSMenu *servicesMenu = [[NSMenu alloc] init];
    servicesItem.submenu = servicesMenu;
    [appMenu addItem:servicesItem];
    NSApp.servicesMenu = servicesMenu;
    [appMenu addItem:[NSMenuItem separatorItem]];
    [appMenu addItemWithTitle:MDVTr(@"Hide ESP") action:@selector(hide:) keyEquivalent:@"h"];
    NSMenuItem *hideOthers = [appMenu addItemWithTitle:MDVTr(@"Hide Others")
                                                action:@selector(hideOtherApplications:)
                                         keyEquivalent:@"h"];
    hideOthers.keyEquivalentModifierMask = NSEventModifierFlagCommand | NSEventModifierFlagOption;
    [appMenu addItemWithTitle:MDVTr(@"Show All") action:@selector(unhideAllApplications:) keyEquivalent:@""];
    [appMenu addItem:[NSMenuItem separatorItem]];
    [appMenu addItemWithTitle:MDVTr(@"Quit ESP") action:@selector(terminate:) keyEquivalent:@"q"];

    NSMenuItem *fileItem = [[NSMenuItem alloc] init];
    [mainMenu addItem:fileItem];
    NSMenu *fileMenu = [[NSMenu alloc] initWithTitle:MDVTr(@"File")];
    fileItem.submenu = fileMenu;
    [self addRustItem:fileMenu title:@"New Window" key:@"n" tag:MDV_CMD_NEW_WINDOW
            modifiers:NSEventModifierFlagCommand | NSEventModifierFlagShift];
    [self addRustItem:fileMenu title:@"New File" key:@"t" tag:MDV_CMD_NEW_TAB];
    [self addRustItem:fileMenu title:@"New Document…" key:@"n" tag:MDV_CMD_NEW];
    [self addRustItem:fileMenu title:@"Open…" key:@"o" tag:MDV_CMD_OPEN];
    [self addRustItem:fileMenu
                title:@"Open Folder…"
                  key:@"o"
                  tag:MDV_CMD_OPEN_FOLDER
            modifiers:NSEventModifierFlagCommand | NSEventModifierFlagShift];
    [fileMenu addItem:[NSMenuItem separatorItem]];
    [self addRustItem:fileMenu title:@"Save" key:@"s" tag:MDV_CMD_SAVE];
    [self addRustItem:fileMenu
                title:@"Save As…"
                  key:@"S"
                  tag:MDV_CMD_SAVE_AS
            modifiers:NSEventModifierFlagCommand | NSEventModifierFlagShift];
    [self addRustItem:fileMenu title:@"Reload from Disk" key:@"r" tag:MDV_CMD_RELOAD];
    [self addRustItem:fileMenu
                title:@"Export as HTML…"
                  key:@"e"
                  tag:MDV_CMD_EXPORT
            modifiers:NSEventModifierFlagCommand | NSEventModifierFlagShift];
    [fileMenu addItem:[NSMenuItem separatorItem]];
    [self addRustItem:fileMenu title:@"Close" key:@"w" tag:MDV_CMD_CLOSE_TAB];

    NSMenuItem *editItem = [[NSMenuItem alloc] init];
    [mainMenu addItem:editItem];
    NSMenu *editMenu = [[NSMenu alloc] initWithTitle:MDVTr(@"Edit")];
    editItem.submenu = editMenu;
    [self addRustItem:editMenu title:@"Undo" key:@"z" tag:MDV_CMD_UNDO];
    [self addRustItem:editMenu
                title:@"Redo"
                  key:@"Z"
                  tag:MDV_CMD_REDO
            modifiers:NSEventModifierFlagCommand | NSEventModifierFlagShift];
    [editMenu addItem:[NSMenuItem separatorItem]];
    [editMenu addItemWithTitle:MDVTr(@"Cut") action:@selector(cut:) keyEquivalent:@"x"];
    [editMenu addItemWithTitle:MDVTr(@"Copy") action:@selector(copy:) keyEquivalent:@"c"];
    [editMenu addItemWithTitle:MDVTr(@"Paste") action:@selector(paste:) keyEquivalent:@"v"];
    [self addRustItem:editMenu title:@"Select All" key:@"a" tag:MDV_CMD_SELECT_ALL];

    NSMenuItem *viewItem = [[NSMenuItem alloc] init];
    [mainMenu addItem:viewItem];
    NSMenu *viewMenu = [[NSMenu alloc] initWithTitle:MDVTr(@"View")];
    viewItem.submenu = viewMenu;
    [self addRustItem:viewMenu title:@"Editor Only" key:@"1" tag:MDV_CMD_MODE_EDIT];
    [self addRustItem:viewMenu title:@"Split View" key:@"2" tag:MDV_CMD_MODE_SPLIT];
    [self addRustItem:viewMenu title:@"Preview Only" key:@"3" tag:MDV_CMD_MODE_PREVIEW];
    [viewMenu addItem:[NSMenuItem separatorItem]];
    [self addRustItem:viewMenu
                title:@"Toggle Light / Dark Theme"
                  key:@"D"
                  tag:MDV_CMD_TOGGLE_THEME
            modifiers:NSEventModifierFlagCommand | NSEventModifierFlagShift];
    [self addRustItem:viewMenu
                title:@"Use System Appearance"
                  key:@""
                  tag:MDV_CMD_SYSTEM_THEME];
    [self addRustItem:viewMenu title:@"Zoom In" key:@"+" tag:MDV_CMD_ZOOM_IN];
    [self addRustItem:viewMenu title:@"Zoom Out" key:@"-" tag:MDV_CMD_ZOOM_OUT];
    [self addRustItem:viewMenu title:@"Actual Size" key:@"0" tag:MDV_CMD_ZOOM_RESET];
    [viewMenu addItem:[NSMenuItem separatorItem]];
    NSMenuItem *fullscreen =
        [self addRustItem:viewMenu
                    title:@"Toggle Full Screen"
                      key:@"f"
                      tag:MDV_CMD_FULLSCREEN
                modifiers:NSEventModifierFlagCommand | NSEventModifierFlagControl];
    (void)fullscreen;
    [self addRustItem:viewMenu title:@"Keyboard Shortcuts" key:@"" tag:MDV_CMD_SHORTCUTS];

    NSMenuItem *windowItem = [[NSMenuItem alloc] init];
    [mainMenu addItem:windowItem];
    NSMenu *windowMenu = [[NSMenu alloc] initWithTitle:MDVTr(@"Window")];
    windowItem.submenu = windowMenu;
    [windowMenu addItemWithTitle:MDVTr(@"Minimize") action:@selector(performMiniaturize:) keyEquivalent:@"m"];
    [windowMenu addItemWithTitle:MDVTr(@"Zoom") action:@selector(performZoom:) keyEquivalent:@""];
    [windowMenu addItem:[NSMenuItem separatorItem]];
    [windowMenu addItemWithTitle:MDVTr(@"Bring All to Front") action:@selector(arrangeInFront:) keyEquivalent:@""];
    NSApp.windowsMenu = windowMenu;

    NSMenuItem *helpItem = [[NSMenuItem alloc] init];
    [mainMenu addItem:helpItem];
    NSMenu *helpMenu = [[NSMenu alloc] initWithTitle:MDVTr(@"Help")];
    helpItem.submenu = helpMenu;
    [self addRustItem:helpMenu title:@"Keyboard Shortcuts" key:@"" tag:MDV_CMD_SHORTCUTS];

    NSApp.mainMenu = mainMenu;
}

- (void)rustCommand:(NSMenuItem *)sender {
    uint64_t win = MDVActiveWinId();
    if (win == 0) {
        return;
    }
    mdv_rust_command(win, 0, (int)sender.tag);
}

- (BOOL)validateMenuItem:(NSMenuItem *)item {
    if (item.action != @selector(rustCommand:)) {
        return YES;
    }
    switch (item.tag) {
        case MDV_CMD_SAVE:
        case MDV_CMD_SAVE_AS:
        case MDV_CMD_EXPORT: {
            MDVWindow *window = MDVActiveWindow();
            return window.hasDoc && window.saveEnabled;
        }
        case MDV_CMD_RELOAD: {
            MDVWindow *window = MDVActiveWindow();
            return window.hasDoc && window.hasPath;
        }
        case MDV_CMD_MODE_EDIT:
        case MDV_CMD_MODE_SPLIT:
        case MDV_CMD_MODE_PREVIEW: {
            MDVWindow *window = MDVActiveWindow();
            return window.hasDoc;
        }
        default:
            return YES;
    }
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    gWindows = [NSMutableDictionary dictionary];
    [self buildMenu];
    self.launched = YES;

    [NSApp activateIgnoringOtherApps:YES];
    mdv_rust_launch();

    for (NSURL *url in self.pendingURLs) {
        if (url.isFileURL) {
            mdv_rust_open_uri(MDVActiveWinId(), url.absoluteString.UTF8String);
        }
    }
    [self.pendingURLs removeAllObjects];

    // Follow the OS appearance live. Both KVO on NSApp.effectiveAppearance and
    // the distributed theme notification are used: the notification covers
    // older systems, KVO covers programmatic appearance changes in tests.
    self.lastSystemDark = mdv_system_is_dark();
    [NSApp addObserver:self
            forKeyPath:@"effectiveAppearance"
               options:NSKeyValueObservingOptionNew
               context:NULL];
    [[NSDistributedNotificationCenter defaultCenter]
        addObserver:self
           selector:@selector(systemAppearanceNotification:)
               name:@"AppleInterfaceThemeChangedNotification"
             object:nil];

    // Belt-and-suspenders: KVO and the distributed notification cover every
    // macOS version we support, but a cheap poll guarantees that a missed
    // notification can never leave the app on the old theme.
    dispatch_source_t appearanceTimer =
        dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
    dispatch_source_set_timer(appearanceTimer,
                              dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1000 * NSEC_PER_MSEC)),
                              (uint64_t)(1000 * NSEC_PER_MSEC),
                              (uint64_t)(100 * NSEC_PER_MSEC));
    __weak MDVAppDelegate *weakSelf = self;
    dispatch_source_set_event_handler(appearanceTimer, ^{
        [weakSelf systemAppearanceMayHaveChanged];
    });
    dispatch_resume(appearanceTimer);
    self.appearanceTimer = appearanceTimer;

    [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskKeyDown
                                          handler:^NSEvent *(NSEvent *event) {
                                              NSEventModifierFlags relevant =
                                                  event.modifierFlags &
                                                  (NSEventModifierFlagCommand | NSEventModifierFlagControl |
                                                   NSEventModifierFlagOption | NSEventModifierFlagShift);
                                              // F11 keeps working like on Linux.
                                              if (event.keyCode == 103 && relevant == 0) {
                                                  uint64_t win = MDVActiveWinId();
                                                  if (win != 0) {
                                                      mdv_rust_command(win, 0, MDV_CMD_FULLSCREEN);
                                                  }
                                                  return nil;
                                              }
                                              return event;
                                          }];
}

- (void)systemAppearanceMayHaveChanged {
    NSInteger dark = mdv_system_is_dark();
    if (dark == self.lastSystemDark) {
        return;
    }
    self.lastSystemDark = dark;
    if (gDebug) {
        fprintf(stderr, "mdview: system appearance -> %s\n", dark ? "dark" : "light");
    }
    mdv_rust_system_theme_changed((int)dark);
}

- (void)observeValueForKeyPath:(NSString *)keyPath
                      ofObject:(id)object
                        change:(NSDictionary<NSKeyValueChangeKey, id> *)change
                       context:(void *)context {
    if ([keyPath isEqualToString:@"effectiveAppearance"]) {
        [self systemAppearanceMayHaveChanged];
        return;
    }
    [super observeValueForKeyPath:keyPath ofObject:object change:change context:context];
}

- (void)systemAppearanceNotification:(NSNotification *)notification {
    dispatch_async(dispatch_get_main_queue(), ^{
        [self systemAppearanceMayHaveChanged];
    });
}

- (void)applicationWillTerminate:(NSNotification *)notification {
    [NSApp removeObserver:self forKeyPath:@"effectiveAppearance"];
    [[NSDistributedNotificationCenter defaultCenter] removeObserver:self];
    if (self.appearanceTimer) {
        dispatch_source_cancel(self.appearanceTimer);
        self.appearanceTimer = nil;
    }
}

- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)sender {
    return YES;
}

- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)sender {
    // 1: nothing unsaved, quit now. 0: a save/discard sheet is open; the quit is
    // postponed until Rust has saved everything, then Rust calls
    // mdv_app_terminate() again. -1: busy, stay open.
    int decision = mdv_rust_quit_request();
    if (decision == 1) {
        // Let the windows close without a second save prompt during teardown.
        for (MDVWindow *window in gWindows.allValues) {
            window.forceClose = YES;
        }
        return NSTerminateNow;
    }
    return NSTerminateCancel;
}

- (void)application:(NSApplication *)application openURLs:(NSArray<NSURL *> *)urls {
    for (NSURL *url in urls) {
        if (url.isFileURL) {
            if (self.launched) {
                mdv_rust_open_uri(MDVActiveWinId(), url.absoluteString.UTF8String);
            } else {
                [self.pendingURLs addObject:url];
            }
        }
    }
}

@end

/* ------------------------------------------------------------------------- *
 * Shell entry points
 * ------------------------------------------------------------------------- */

void mdv_set_app_icon(const char *path) {
    NSString *file = MDVString(path);
    if (file.length == 0) {
        return;
    }
    NSImage *image = [[NSImage alloc] initWithContentsOfFile:file];
    if (image) {
        [NSApp setApplicationIconImage:image];
    }
}

void mdv_run_app(int debug) {
    gDebug = debug != 0;
    @autoreleasepool {
        NSApplication *application = [NSApplication sharedApplication];
        [application setActivationPolicy:NSApplicationActivationPolicyRegular];
        gDelegate = [[MDVAppDelegate alloc] init];
        application.delegate = gDelegate;
        [application run];
    }
}

void mdv_set_language(const char *locale) {
    (void)locale;
    if (gDebug) {
        fprintf(stderr, "mdview: native menu language -> %s (File=%s)\n",
                locale ?: "en", MDVTr(@"File").UTF8String);
    }
    if (gDelegate) {
        [gDelegate buildMenu];
    }
}

void mdv_window_create(uint64_t win) {
    if (!gWindows) {
        gWindows = [NSMutableDictionary dictionary];
    }
    MDVWindow *previous = MDVActiveWindow();
    MDVWindow *window = [[MDVWindow alloc] initWithId:win];
    if (previous && previous.window != window.window) {
        // Cascade a new window from the one the user was looking at. Restored
        // windows overwrite this with their saved frame from Rust.
        NSRect frame = previous.window.frame;
        NSScreen *screen = previous.window.screen ?: NSScreen.mainScreen;
        NSRect visible = screen.visibleFrame;
        frame.origin.x += 28;
        frame.origin.y -= 28;
        if (frame.origin.x + frame.size.width > NSMaxX(visible)) {
            frame.origin.x = NSMinX(visible) + 28;
        }
        if (frame.origin.y < NSMinY(visible)) {
            frame.origin.y = NSMaxY(visible) - frame.size.height - 28;
        }
        [window.window setFrame:frame display:NO];
    }
    gWindows[@(win)] = window;
    [window.window makeKeyAndOrderFront:nil];
    [window selectTabWithId:0];
    if (gDebug) {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(700 * NSEC_PER_MSEC)),
                       dispatch_get_main_queue(), ^{
                           fprintf(stderr,
                                   "mdview: layout window=%s header=%s tabs=%s content=%s "
                                   "mode=%s themeButton=%s tabItems=%lu\n",
                                   NSStringFromRect(window.window.frame).UTF8String,
                                   NSStringFromRect(window.header.frame).UTF8String,
                                   NSStringFromRect(window.tabBar.frame).UTF8String,
                                   NSStringFromRect(window.content.frame).UTF8String,
                                   NSStringFromRect(window.modeGroup.frame).UTF8String,
                                   NSStringFromRect(window.themeButton.frame).UTF8String,
                                   (unsigned long)window.tabs.count);
                           fprintf(stderr, "mdview: buttons open=%s save=%s theme=%s\n",
                                   NSStringFromRect(window.openButton.frame).UTF8String,
                                   NSStringFromRect(window.saveButton.frame).UTF8String,
                                   NSStringFromRect(window.themeButton.frame).UTF8String);
                           const char *snapshot = getenv("MDVIEW_SNAPSHOT");
                           if (snapshot && *snapshot) {
                               NSString *base = MDVString(snapshot);
                               MDVWriteSnapshot(window.header,
                                                [base stringByAppendingString:@"-header.png"]);
                               MDVWriteSnapshot(window.tabBar,
                                                [base stringByAppendingString:@"-tabs.png"]);
                               MDVWriteSnapshot(window.window.contentView.superview,
                                                [base stringByAppendingString:@"-window.png"]);
                           }
                       });
    }
}

void mdv_window_present(uint64_t win) {
    MDVWindow *window = MDVWindowFor(win);
    [window.window makeKeyAndOrderFront:nil];
}

void mdv_window_close(uint64_t win) {
    MDVWindow *window = MDVWindowFor(win);
    window.forceClose = YES;
    [window.window close];
}

int mdv_window_is_maximized(uint64_t win) {
    MDVWindow *window = MDVWindowFor(win);
    return window && [window.window isZoomed] ? 1 : 0;
}

int mdv_window_get_frame(uint64_t win, double *x, double *y, double *width, double *height) {
    MDVWindow *window = MDVWindowFor(win);
    if (!window || !window.window || !x || !y || !width || !height) {
        return 0;
    }
    NSRect frame = window.window.frame;
    *x = frame.origin.x;
    *y = frame.origin.y;
    *width = frame.size.width;
    *height = frame.size.height;
    return 1;
}

void mdv_window_set_frame(uint64_t win, double x, double y, double width, double height) {
    MDVWindow *window = MDVWindowFor(win);
    if (!window || !window.window) {
        return;
    }
    // Keep a restored window reachable on the current display layout. A saved
    // frame may refer to a monitor that has since been disconnected.
    NSPoint center = NSMakePoint(x + width / 2.0, y + height / 2.0);
    NSScreen *screen = NSScreen.mainScreen;
    for (NSScreen *candidate in NSScreen.screens) {
        if (NSPointInRect(center, candidate.frame)) {
            screen = candidate;
            break;
        }
    }
    NSRect visible = screen ? screen.visibleFrame : NSMakeRect(0, 0, 1280, 800);
    width = fmax(620.0, fmin(width, visible.size.width));
    height = fmax(460.0, fmin(height, visible.size.height));
    x = fmin(fmax(x, NSMinX(visible)), NSMaxX(visible) - width);
    y = fmin(fmax(y, NSMinY(visible)), NSMaxY(visible) - height);
    [window.window setFrame:NSMakeRect(x, y, width, height) display:YES];
}

void mdv_window_action(uint64_t win, const char *action) {
    MDVWindow *window = MDVWindowFor(win);
    if (!window) {
        return;
    }
    NSString *name = MDVString(action) ?: @"";
    if ([name isEqualToString:@"drag"]) {
        NSEvent *event = NSApp.currentEvent;
        if (event) {
            [window.window performWindowDragWithEvent:event];
        }
    } else if ([name isEqualToString:@"minimize"]) {
        [window.window miniaturize:nil];
    } else if ([name isEqualToString:@"toggle-maximize"]) {
        [window.window performZoom:nil];
    } else if ([name isEqualToString:@"close"]) {
        mdv_rust_command(window.winId, 0, MDV_CMD_CLOSE_TAB);
    } else if ([name isEqualToString:@"menu"]) {
        NSMenu *menu = [[NSMenu alloc] initWithTitle:@""];
        [menu setAutoenablesItems:NO];
        NSArray<NSArray *> *entries = @[
            @[ MDVTr(@"New File"), @(MDV_CMD_NEW_TAB) ],
            @[ MDVTr(@"New Document…"), @(MDV_CMD_NEW) ],
            @[ MDVTr(@"Open…"), @(MDV_CMD_OPEN) ],
            @[ MDVTr(@"Open Folder…"), @(MDV_CMD_OPEN_FOLDER) ],
            @[ MDVTr(@"Save"), @(MDV_CMD_SAVE) ],
            @[ MDVTr(@"Save As…"), @(MDV_CMD_SAVE_AS) ],
            @[ MDVTr(@"Reload from Disk"), @(MDV_CMD_RELOAD) ],
            @[ MDVTr(@"Export as HTML…"), @(MDV_CMD_EXPORT) ],
            @[ MDVTr(@"Settings…"), @(MDV_CMD_SETTINGS) ],
            @[ MDVTr(@"Keyboard Shortcuts"), @(MDV_CMD_SHORTCUTS) ],
            @[ MDVTr(@"About ESP"), @(MDV_CMD_ABOUT) ],
        ];
        for (NSArray *entry in entries) {
            NSMenuItem *item = [[NSMenuItem alloc] initWithTitle:entry[0]
                                                          action:@selector(rustCommand:)
                                                   keyEquivalent:@""];
            item.target = NSApp.delegate;
            item.tag = [entry[1] intValue];
            item.enabled = YES;
            [menu addItem:item];
        }
        NSRect bounds = window.root.bounds;
        [menu popUpMenuPositioningItem:nil
                            atLocation:NSMakePoint(NSMaxX(bounds) - 18, NSMaxY(bounds) - 30)
                                inView:window.root];
    }
}

void mdv_window_set_title(uint64_t win, const char *title) {
    MDVWindow *window = MDVWindowFor(win);
    window.window.title = MDVString(title) ?: @"ESP";
}

void mdv_window_toggle_fullscreen(uint64_t win) {
    MDVWindow *window = MDVWindowFor(win);
    [window.window toggleFullScreen:nil];
}

void mdv_window_set_doc_state(uint64_t win, int has_doc, int has_path, int dirty, int save_enabled) {
    MDVWindow *window = MDVWindowFor(win);
    window.hasPath = has_path != 0;
    [window setDocState:has_doc != 0 hasPath:has_path != 0 dirty:dirty != 0];
    window.saveEnabled = save_enabled != 0;
    window.saveButton.enabled = window.saveEnabled;
}

void mdv_window_sync_mode(uint64_t win, const char *mode) {
    MDVWindow *window = MDVWindowFor(win);
    [window syncMode:MDVString(mode) ?: @"split"];
}

void mdv_window_set_mode_visible(uint64_t win, int visible) {
    MDVWindow *window = MDVWindowFor(win);
    if (!window) {
        return;
    }
    // Hide the whole group, not just its segments: code and binary documents
    // have no split preview, and hiding only the buttons left the empty pill
    // floating in the title bar.
    window.modeGroup.hidden = visible == 0;
    for (MDVSegmentButton *button in window.modeButtons) {
        button.hidden = visible == 0;
    }
}

void mdv_window_apply_theme(uint64_t win, const char *theme) {
    MDVWindow *window = MDVWindowFor(win);
    [window applyTheme:MDVString(theme) ?: @"light"];
}

void mdv_window_set_header_transparent(uint64_t win, int transparent) {
    MDVWindow *window = MDVWindowFor(win);
    if (!window) {
        return;
    }
    window.header.fadesOut = transparent != 0;
    [window.header setNeedsDisplay:YES];
}

void mdv_tab_create(uint64_t win, uint64_t tab, const char *index_uri) {
    MDVWindow *window = MDVWindowFor(win);
    [window addTabWithId:tab indexURI:MDVString(index_uri) ?: @""];
}

void mdv_tab_load(uint64_t win, uint64_t tab, const char *uri) {
    MDVTab *view = MDVWindowFor(win).tabs[@(tab)];
    [view loadURI:MDVString(uri) ?: @""];
}

void mdv_tab_remove(uint64_t win, uint64_t tab) {
    [MDVWindowFor(win) removeTabWithId:tab];
}

void mdv_tab_select(uint64_t win, uint64_t tab) {
    [MDVWindowFor(win) selectTabWithId:tab];
}

void mdv_tab_update(uint64_t win, uint64_t tab, const char *title, int dirty, const char *tooltip) {
    MDVWindow *window = MDVWindowFor(win);
    MDVTab *view = window.tabs[@(tab)];
    if (!view) {
        return;
    }
    view.displayTitle = MDVString(title) ?: @"Untitled";
    view.dirty = dirty != 0;
    view.tabButton.toolTip = MDVString(tooltip);
    view.tabItem.toolTip = MDVString(tooltip);
    [window updateTabWidths];
    [window applyTabStyles];
}

void mdv_tab_reorder(uint64_t win, uint64_t tab, uint32_t index) {
    MDVWindow *window = MDVWindowFor(win);
    [window reorderTabWithId:tab index:index];
}

void mdv_tab_set_pinned(uint64_t win, uint64_t tab, int pinned) {
    MDVWindow *window = MDVWindowFor(win);
    [window setPinned:pinned != 0 forTab:tab];
}

void mdv_tab_set_bar_visible(uint64_t win, int visible) {
    MDVWindow *window = MDVWindowFor(win);
    if (window) {
        // The bar shows exactly when there is more than one tab; keep the
        // content-top constraint in sync with the actual tab count.
        [window updateTabBarVisibility];
        (void)visible;
    }
}

void mdv_tab_set_zoom(uint64_t win, uint64_t tab, double zoom) {
    MDVTab *view = MDVWindowFor(win).tabs[@(tab)];
    view.webView.pageZoom = zoom;
}

void mdv_tab_set_background(uint64_t win, uint64_t tab, const char *color) {
    MDVTab *view = MDVWindowFor(win).tabs[@(tab)];
    if (@available(macOS 12.0, *)) {
        view.webView.underPageBackgroundColor = MDVColorFromHex(MDVString(color));
    }
}

void mdv_tab_focus(uint64_t win, uint64_t tab) {
    MDVWindow *window = MDVWindowFor(win);
    MDVTab *view = window.tabs[@(tab)];
    if (view) {
        [window.window makeFirstResponder:view.webView];
    }
}

void mdv_tab_eval(uint64_t win, uint64_t tab, const char *script, uint64_t req, int return_string) {
    MDVTab *view = MDVWindowFor(win).tabs[@(tab)];
    if (!view) {
        mdv_rust_js_result(req, NULL, 0);
        return;
    }
    [view evaluate:MDVString(script) ?: @"" request:req returnString:return_string != 0];
}

void mdv_tab_watch(uint64_t win, uint64_t tab, const char *path) {
    MDVTab *view = MDVWindowFor(win).tabs[@(tab)];
    [view watchPath:MDVString(path)];
}

void mdv_tab_unwatch(uint64_t win, uint64_t tab) {
    MDVTab *view = MDVWindowFor(win).tabs[@(tab)];
    [view unwatch];
}

/* -- Panels ---------------------------------------------------------------- */

void mdv_dialog_open(uint64_t win, uint64_t req, const char *dir) {
    MDVWindow *window = MDVWindowFor(win);
    if (!window) {
        mdv_rust_dialog_path(req, NULL);
        return;
    }
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.canChooseFiles = YES;
    panel.canChooseDirectories = NO;
    panel.allowsMultipleSelection = NO;
    // The panel does not restrict the selection: any file can be opened and is
    // then shown as a rich document, plain text or the binary viewer.
    NSString *directory = MDVString(dir);
    if (directory.isAbsolutePath) {
        panel.directoryURL = [NSURL fileURLWithPath:directory isDirectory:YES];
    }
    [panel beginSheetModalForWindow:window.window
                  completionHandler:^(NSModalResponse response) {
                      NSString *path = response == NSModalResponseOK ? panel.URL.path : nil;
                      mdv_rust_dialog_path(req, path.UTF8String);
                  }];
}

void mdv_dialog_folder(uint64_t win, uint64_t req, const char *dir) {
    MDVWindow *window = MDVWindowFor(win);
    if (!window) {
        mdv_rust_dialog_path(req, NULL);
        return;
    }
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.canChooseFiles = NO;
    panel.canChooseDirectories = YES;
    panel.allowsMultipleSelection = NO;
    panel.title = MDVTr(@"Open Folder");
    NSString *directory = MDVString(dir);
    if (directory.isAbsolutePath) {
        panel.directoryURL = [NSURL fileURLWithPath:directory isDirectory:YES];
    }
    [panel beginSheetModalForWindow:window.window
                  completionHandler:^(NSModalResponse response) {
                      NSString *path = response == NSModalResponseOK ? panel.URL.path : nil;
                      mdv_rust_dialog_path(req, path.UTF8String);
                  }];
}

void mdv_dialog_save(uint64_t win, uint64_t req, const char *dir, const char *name,
                     const char *ext, const char *title) {
    MDVWindow *window = MDVWindowFor(win);
    if (!window) {
        mdv_rust_dialog_path(req, NULL);
        return;
    }
    NSSavePanel *panel = [NSSavePanel savePanel];
    panel.title = MDVString(title) ?: MDVTr(@"Save");
    NSString *suggested = MDVString(name) ?: @"Untitled.md";
    panel.nameFieldStringValue = suggested;
    (void)ext;
    panel.canCreateDirectories = YES;
    panel.extensionHidden = NO;
    NSString *directory = MDVString(dir);
    if (directory.isAbsolutePath) {
        panel.directoryURL = [NSURL fileURLWithPath:directory isDirectory:YES];
    }
    [panel beginSheetModalForWindow:window.window
                  completionHandler:^(NSModalResponse response) {
                      NSString *path = response == NSModalResponseOK ? panel.URL.path : nil;
                      mdv_rust_dialog_path(req, path.UTF8String);
                  }];
}

void mdv_dialog_confirm(uint64_t win, uint64_t req, const char *title, const char *detail,
                        const char *accept, const char *reject, const char *cancel) {
    MDVWindow *window = MDVWindowFor(win);
    if (!window) {
        mdv_rust_dialog_answer(req, 0);
        return;
    }
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = MDVString(title) ?: @"";
    alert.informativeText = MDVString(detail) ?: @"";
    alert.alertStyle = NSAlertStyleWarning;
    [alert addButtonWithTitle:MDVString(accept) ?: MDVTr(@"Save")];
    [alert addButtonWithTitle:MDVString(reject) ?: MDVTr(@"Discard")];
    [alert addButtonWithTitle:MDVString(cancel) ?: MDVTr(@"Cancel")];
    [alert beginSheetModalForWindow:window.window
                  completionHandler:^(NSModalResponse response) {
                      int answer = 0;
                      if (response == NSAlertFirstButtonReturn) {
                          answer = 2;
                      } else if (response == NSAlertSecondButtonReturn) {
                          answer = 1;
                      }
                      mdv_rust_dialog_answer(req, answer);
                  }];
}

void mdv_dialog_alert(uint64_t win, const char *title, const char *detail) {
    MDVWindow *window = MDVWindowFor(win);
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = MDVString(title) ?: @"";
    alert.informativeText = MDVString(detail) ?: @"";
    alert.alertStyle = NSAlertStyleWarning;
    [alert addButtonWithTitle:MDVTr(@"OK")];
    if (window) {
        [alert beginSheetModalForWindow:window.window
                      completionHandler:^(NSModalResponse response) {
                          (void)response;
                      }];
    } else {
        [alert runModal];
    }
}

void mdv_show_about(const char *version) {
    NSDictionary *options = @{
        NSAboutPanelOptionApplicationName : @"ESP",
        NSAboutPanelOptionApplicationVersion : MDVString(version) ?: @"",
        NSAboutPanelOptionCredits : [[NSAttributedString alloc]
            initWithString:[NSString
                stringWithFormat:@"%@\n\n%@",
                                 MDVTr(@"A fast, native Markdown, CSV, todo.txt and Graphviz DOT reader and editor with live Mermaid diagrams, LaTeX math, CSV tables and a split preview."),
                                 MDVTr(@"MIT licensed.")]],
    };
    [NSApp orderFrontStandardAboutPanelWithOptions:options];
}

void mdv_open_external(const char *uri) {
    NSURL *url = [NSURL URLWithString:MDVString(uri) ?: @""];
    if (url) {
        [[NSWorkspace sharedWorkspace] openURL:url];
    }
}

int mdv_system_is_dark(void) {
    NSAppearance *appearance = [NSApp effectiveAppearance];
    if (!appearance) {
        return 0;
    }
    NSAppearanceName best = [appearance
        bestMatchFromAppearancesWithNames:@[ NSAppearanceNameDarkAqua, NSAppearanceNameAqua ]];
    return [best isEqualToString:NSAppearanceNameDarkAqua] ? 1 : 0;
}

void mdv_app_terminate(void) {
    // Never terminate synchronously: callers may be inside a Rust callback and
    // AppKit would re-enter Rust through applicationShouldTerminate.
    dispatch_async(dispatch_get_main_queue(), ^{
        [NSApp terminate:nil];
    });
}

void mdv_later(uint64_t req, int ms) {
    int64_t delay = (int64_t)ms * (int64_t)NSEC_PER_MSEC;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, delay), dispatch_get_main_queue(), ^{
        mdv_rust_timer(req);
    });
}
