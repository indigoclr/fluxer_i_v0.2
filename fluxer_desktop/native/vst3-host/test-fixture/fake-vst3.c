// Fake VST3 plugin for known-signal proof: one Audio Module Class,
// combined component+processor+controller, gain 0.5, latency 64.
#include <stdint.h>
#include <string.h>
#include <stdlib.h>

typedef int32_t tresult;
typedef unsigned char TUID[16];
/* add44: INLINE_UID byte order is platform-dependent. Windows
   (COM_COMPATIBLE=1) uses COM GUID memory layout; elsewhere flat
   big-endian words. The fixture must mirror a real plugin per OS,
   or it masks the host's kNoInterface defect (io build37). */
static const TUID IID_FUNKNOWN = {0,0,0,0,0,0,0,0,0xC0,0,0,0,0,0,0,0x46};
#ifdef _WIN32
static const TUID IID_COMPONENT = {0x31,0xFF,0x31,0xE8,0xD5,0xF2,0x01,0x43,0x92,0x8E,0xBB,0xEE,0x25,0x69,0x78,0x02};
static const TUID IID_PROCESSOR = {0x99,0x3F,0x04,0x42,0xDA,0xB7,0x3C,0x45,0xA5,0x69,0xE7,0x9D,0x9A,0xAE,0xC3,0x3D};
static const TUID IID_CONTROLLER = {0xE3,0xBB,0xD7,0xDC,0x42,0x77,0x8D,0x44,0xA8,0x74,0xAA,0xCC,0x97,0x9C,0x75,0x9E};
static const TUID IID_FACTORY = {0x1C,0x81,0x4D,0x7A,0x11,0x52,0x1F,0x4A,0xAE,0xD9,0xD2,0xEE,0x0B,0x43,0xBF,0x9F};
static const TUID IID_FACTORY2 = {0x50,0xB6,0x07,0x00,0x4B,0xF2,0x0B,0x4C,0xA4,0x64,0xED,0xB9,0xF0,0x0B,0x2A,0xBB};
static const TUID IID_FACTORY3 = {0xAB,0xA2,0x55,0x45,0x23,0xC1,0x57,0x4E,0x9B,0x12,0x29,0x10,0x36,0x87,0x89,0x31};
#else
static const TUID IID_COMPONENT = {0xE8,0x31,0xFF,0x31,0xF2,0xD5,0x43,0x01,0x92,0x8E,0xBB,0xEE,0x25,0x69,0x78,0x02};
static const TUID IID_PROCESSOR = {0x42,0x04,0x3F,0x99,0xB7,0xDA,0x45,0x3C,0xA5,0x69,0xE7,0x9D,0x9A,0xAE,0xC3,0x3D};
static const TUID IID_CONTROLLER = {0xDC,0xD7,0xBB,0xE3,0x77,0x42,0x44,0x8D,0xA8,0x74,0xAA,0xCC,0x97,0x9C,0x75,0x9E};
static const TUID IID_FACTORY = {0x7A,0x4D,0x81,0x1C,0x52,0x11,0x4A,0x1F,0xAE,0xD9,0xD2,0xEE,0x0B,0x43,0xBF,0x9F};
static const TUID IID_FACTORY2 = {0x00,0x07,0xB6,0x50,0xF2,0x4B,0x4C,0x0B,0xA4,0x64,0xED,0xB9,0xF0,0x0B,0x2A,0xBB};
static const TUID IID_FACTORY3 = {0x45,0x55,0xA2,0xAB,0xC1,0x23,0x4E,0x57,0x9B,0x12,0x29,0x10,0x36,0x87,0x89,0x31};
#endif
static const TUID CLASS_ID = {0x11,0x22,0x33,0x44,0x55,0x66,0x77,0x88,0x99,0xAA,0xBB,0xCC,0xDD,0xEE,0xFF,0x00};

struct Obj { void* vtable; int refs; };
static int host_context_set = 0;

static tresult qi_common(struct Obj* o, const TUID iid, void** out, const TUID* extra, int n) {
    if (memcmp(iid, IID_FUNKNOWN, 16) == 0) { o->refs++; *out = o; return 0; }
    for (int i = 0; i < n; i++) if (memcmp(iid, extra[i], 16) == 0) { o->refs++; *out = o; return 0; }
    *out = 0; return -2147467262;
}
static uint32_t add_ref(struct Obj* o) { return ++o->refs; }
static uint32_t release_obj(struct Obj* o) { int r = --o->refs; if (r == 0) free(o); return r; }

// Component vtable: FUnknown, initialize, terminate, getControllerClassId,
// setIoMode, getBusCount, getBusInfo, getRoutingInfo, activateBus,
// setActive, setState, getState. Processor and controller are separate
// interface pointers sharing the object via offset vtables is complex in C;
// instead the component QI returns dedicated sub-objects.
struct Plugin { void* comp_vt; void* proc_vt; void* ctrl_vt; int refs; };
static tresult comp_qi(struct Plugin* p, const TUID iid, void** out);
static uint32_t comp_add(struct Plugin* p) { return ++p->refs; }
static uint32_t comp_rel(struct Plugin* p) { int r = --p->refs; if (r == 0) free(p); return r; }
static tresult ok0(void* a) { (void)a; return 0; }
static tresult ok1(void* a, void* b) { (void)a; (void)b; return 0; }
static tresult ok2(void* a, void* b, void* c) { (void)a; (void)b; (void)c; return 0; }
static tresult get_ctrl_id(void* a, TUID out) { (void)a; memcpy(out, CLASS_ID, 16); return 0; }
static int32_t get_bus_count(void* a, int32_t media, int32_t dir) { (void)a; (void)dir; return media == 0 ? 1 : 0; }
static tresult get_bus_info(void* a, int32_t media, int32_t dir, int32_t idx, void* info) {
    (void)a; (void)idx;
    memset(info, 0, 280);
    int32_t* fields = info;
    fields[0] = media; fields[1] = dir; fields[2] = 2;
    return 0;
}
static tresult activate_bus(void* a, int32_t m, int32_t d, int32_t i, uint8_t s) { (void)a;(void)m;(void)d;(void)i;(void)s; return 0; }

static void* comp_vtable[] = {
    (void*)comp_qi, (void*)comp_add, (void*)comp_rel,
    (void*)ok1, (void*)ok0, (void*)get_ctrl_id, (void*)ok1,
    (void*)get_bus_count, (void*)get_bus_info, (void*)ok2,
    (void*)activate_bus, (void*)ok1, (void*)ok1, (void*)ok1,
};

// Processor sub-object: first field vtable, second back-pointer.
struct Sub { void* vt; struct Plugin* plugin; };
static tresult sub_qi(struct Sub* s, const TUID iid, void** out) { return comp_qi(s->plugin, iid, out); }
static uint32_t sub_add(struct Sub* s) { return comp_add(s->plugin); }
static uint32_t sub_rel(struct Sub* s) { return comp_rel(s->plugin); }
static tresult set_bus_arr(void* a, uint64_t* in, int32_t ni, uint64_t* out, int32_t no) {
    (void)a;
    // Accept stereo (3) or mono speaker M (1<<19) only.
    for (int i = 0; i < ni; i++) if (in[i] != 3 && in[i] != (1ull << 19)) return 1;
    for (int i = 0; i < no; i++) if (out[i] != 3 && out[i] != (1ull << 19)) return 1;
    return 0;
}
static tresult get_bus_arr(void* a, int32_t dir, int32_t idx, uint64_t* arr) { (void)a;(void)dir;(void)idx; *arr = 3; return 0; }
static uint32_t get_latency(void* a) { (void)a; return 64; }
static uint32_t get_tail(void* a) { (void)a; return 0; }
struct AudioBusBuffers { int32_t numChannels; uint64_t silenceFlags; float** channelBuffers; };
struct ProcessData {
    int32_t processMode, symbolicSampleSize, numSamples, numInputs, numOutputs;
    struct AudioBusBuffers *inputs, *outputs;
    void *inParams, *outParams, *inEvents, *outEvents, *context;
};
static tresult process(void* a, struct ProcessData* data) {
    (void)a;
    for (int ch = 0; ch < data->outputs[0].numChannels; ch++) {
        float* in = data->inputs[0].channelBuffers[ch];
        float* out = data->outputs[0].channelBuffers[ch];
        for (int i = 0; i < data->numSamples; i++) out[i] = in[i] * 0.5f;
    }
    return 0;
}
static void* proc_vtable[] = {
    (void*)sub_qi, (void*)sub_add, (void*)sub_rel,
    (void*)set_bus_arr, (void*)get_bus_arr, (void*)ok1, (void*)get_latency,
    (void*)ok1, (void*)ok1, (void*)process, (void*)get_tail,
};
static void* ctrl_vtable[] = {
    (void*)sub_qi, (void*)sub_add, (void*)sub_rel,
    (void*)ok1, (void*)ok0, (void*)ok1, (void*)ok1, (void*)ok1,
    (void*)ok0, (void*)ok2, (void*)ok2, (void*)ok2, (void*)ok2, (void*)ok2,
    (void*)ok1, (void*)ok1, (void*)ok1, (void*)ok0,
};

static tresult comp_qi(struct Plugin* p, const TUID iid, void** out) {
    if (memcmp(iid, IID_FUNKNOWN, 16) == 0 || memcmp(iid, IID_COMPONENT, 16) == 0) {
        p->refs++; *out = p; return 0;
    }
    if (memcmp(iid, IID_PROCESSOR, 16) == 0) {
        struct Sub* s = malloc(sizeof(struct Sub)); s->vt = proc_vtable; s->plugin = p;
        p->refs++; *out = s; return 0;
    }
    if (memcmp(iid, IID_CONTROLLER, 16) == 0) {
        struct Sub* s = malloc(sizeof(struct Sub)); s->vt = ctrl_vtable; s->plugin = p;
        p->refs++; *out = s; return 0;
    }
    *out = 0; return -2147467262;
}

// Factory: IPluginFactory / 2 / 3 are SEPARATE interface pointers with
// separate vtables (7 / 8 / 10 slots) and offset `this` pointers, like a
// real shell (WaveShell). A host that reads getClassInfo2/setHostContext
// past the end of the IPluginFactory vtable, or passes the wrong `this`,
// must fail here instead of being masked by one shared vtable.
struct Factory { void* vt; void* vt2; void* vt3; int refs; };
static struct Factory* fact_from2(void* p) { return (struct Factory*)((char*)p - sizeof(void*)); }
static struct Factory* fact_from3(void* p) { return (struct Factory*)((char*)p - 2 * sizeof(void*)); }
static tresult fact_qi(struct Factory* f, const TUID iid, void** out) {
    if (memcmp(iid, IID_FUNKNOWN, 16) == 0 || memcmp(iid, IID_FACTORY, 16) == 0) {
        f->refs++; *out = f; return 0;
    }
    if (memcmp(iid, IID_FACTORY2, 16) == 0) { f->refs++; *out = &f->vt2; return 0; }
    if (memcmp(iid, IID_FACTORY3, 16) == 0) { f->refs++; *out = &f->vt3; return 0; }
    *out = 0; return -2147467262;
}
static tresult fact_qi2(void* p, const TUID iid, void** out) { return fact_qi(fact_from2(p), iid, out); }
static tresult fact_qi3(void* p, const TUID iid, void** out) { return fact_qi(fact_from3(p), iid, out); }
static uint32_t fact_add(struct Factory* f) { return ++f->refs; }
static uint32_t fact_rel(struct Factory* f) { return --f->refs; }
static uint32_t fact_add2(void* p) { return fact_add(fact_from2(p)); }
static uint32_t fact_rel2(void* p) { return fact_rel(fact_from2(p)); }
static uint32_t fact_add3(void* p) { return fact_add(fact_from3(p)); }
static uint32_t fact_rel3(void* p) { return fact_rel(fact_from3(p)); }
static tresult fact_info(void* a, void* info) { (void)a; memset(info, 0, 452); strcpy(info, "FakeVendor"); return 0; }
static int32_t fact_count(void* a) { (void)a; return host_context_set ? 1 : 0; }
struct PClassInfo { TUID cid; int32_t cardinality; char category[32]; char name[64]; };
struct PClassInfo2 { TUID cid; int32_t cardinality; char category[32]; char name[64];
    uint32_t classFlags; char subCategories[128]; char vendor[64]; char version[64]; char sdkVersion[64]; };
static tresult fact_class(void* a, int32_t idx, struct PClassInfo* info) {
    (void)a; if (idx != 0) return 1;
    memset(info, 0, sizeof(*info)); memcpy(info->cid, CLASS_ID, 16);
    strcpy(info->category, "Audio Module Class"); strcpy(info->name, "Fake Gain");
    return 0;
}
static tresult fact_class2(void* a, int32_t idx, struct PClassInfo2* info) {
    (void)a; if (idx != 0) return 1;
    memset(info, 0, sizeof(*info)); memcpy(info->cid, CLASS_ID, 16);
    strcpy(info->category, "Audio Module Class"); strcpy(info->name, "Fake Gain");
    strcpy(info->subCategories, "Fx|Dynamics"); strcpy(info->vendor, "FakeVendor");
    strcpy(info->version, "1.0");
    return 0;
}
static tresult fact_create(void* a, const TUID cid, const TUID iid, void** out) {
    (void)a;
    if (memcmp(cid, CLASS_ID, 16) != 0) { *out = 0; return 1; }
    struct Plugin* p = calloc(1, sizeof(struct Plugin));
    p->comp_vt = comp_vtable; p->refs = 1;
    if (memcmp(iid, IID_COMPONENT, 16) == 0) { *out = p; return 0; }
    free(p); *out = 0; return -2147467262;
}
static tresult fact_unicode(void* a, int32_t idx, void* info) { (void)a;(void)idx;(void)info; return 1; }
static tresult fact_host(void* a, void* ctx) { (void)a; (void)ctx; host_context_set = 1; return 0; }
static void* fact_vtable[] = {
    (void*)fact_qi, (void*)fact_add, (void*)fact_rel,
    (void*)fact_info, (void*)fact_count, (void*)fact_class, (void*)fact_create,
};
static void* fact2_vtable[] = {
    (void*)fact_qi2, (void*)fact_add2, (void*)fact_rel2,
    (void*)fact_info, (void*)fact_count, (void*)fact_class, (void*)fact_create,
    (void*)fact_class2,
};
static void* fact3_vtable[] = {
    (void*)fact_qi3, (void*)fact_add3, (void*)fact_rel3,
    (void*)fact_info, (void*)fact_count, (void*)fact_class, (void*)fact_create,
    (void*)fact_class2, (void*)fact_unicode, (void*)fact_host,
};
static struct Factory factory = { fact_vtable, fact2_vtable, fact3_vtable, 1 };
void* GetPluginFactory(void) { factory.refs++; return &factory; }
int ModuleEntry(void* p) { (void)p; return 1; }
int ModuleExit(void) { return 1; }
