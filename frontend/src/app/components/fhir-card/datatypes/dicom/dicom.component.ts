import {Component, Input, OnInit, TemplateRef, ChangeDetectionStrategy} from '@angular/core';
import {
  App,
  AppOptions,
  ToolConfig,
  ViewConfig,
  getAsSimpleTagValues,
} from 'dwv';
import {NgbModal, NgbModalModule, NgbPaginationModule, NgbTooltipModule} from '@ng-bootstrap/ng-bootstrap';
import { VERSION } from '@angular/core';
import {BinaryModel} from '../../../../../lib/models/resources/binary-model';

// Originally copied from dwv-angular; updated for dwv 0.37
// (dwv.image.decoderScripts and dwv.utils were removed in 0.35+).
// Web workers are served from /assets/workers via angular.json
// (node_modules/dwv/dist/assets -> /assets).

const LAYER_GROUP_DIV_ID = 'layerGroup0';

/**
 * dwv 0.35+ starts workers with `new URL('./assets/workers/...', import.meta.url)`.
 * Under the Angular webpack builder that becomes a file:// path inside
 * node_modules, which the browser refuses. Point those workers at the
 * copies served from /assets/workers (see angular.json).
 */
function serveDwvWorkersFromAssets() {
  if (typeof Worker === 'undefined') {
    return;
  }
  const OriginalWorker = Worker;
  class DwvAssetWorker extends OriginalWorker {
    constructor(scriptURL: string | URL, options?: WorkerOptions) {
      const url = String(scriptURL);
      const match = url.match(/\/assets\/workers\/([^/?#]+)$/);
      if (match && (url.startsWith('file:') || url.includes('node_modules/dwv/'))) {
        super(new URL('assets/workers/' + match[1], document.baseURI).href, options);
      } else {
        super(scriptURL, options);
      }
    }
  }
  (window as unknown as {Worker: typeof Worker}).Worker = DwvAssetWorker as unknown as typeof Worker;
}
serveDwvWorkersFromAssets();

const DRAW_SHAPES = ['Ruler'];

function formatTagValue(value: unknown): string {
  if (value === undefined || value === null) {
    return '';
  }
  if (Array.isArray(value)) {
    return value.map((item) => formatTagValue(item)).join('\\');
  }
  if (typeof value === 'object') {
    return JSON.stringify(value);
  }
  return String(value);
}

function metaDataToRows(elements: ReturnType<App['getMetaData']>): {name: string, value: string}[] {
  if (!elements) {
    return [];
  }
  return Object.entries(getAsSimpleTagValues(elements)).map(([name, value]) => ({
    name,
    value: formatTagValue(value),
  }));
}


@Component({
    imports: [NgbModalModule, NgbTooltipModule, NgbPaginationModule],
    providers: [NgbModalModule],
    selector: 'fhir-dicom',
    templateUrl: './dicom.component.html',
    changeDetection: ChangeDetectionStrategy.Eager,
    styleUrls: ['./dicom.component.scss']
})
export class DicomComponent implements OnInit {
  @Input() displayModel: BinaryModel

  public loadProgress = 0;
  public dataLoaded = false;


  public tools = {
    Scroll: new ToolConfig(),
    ZoomAndPan: new ToolConfig(),
    WindowLevel: new ToolConfig(),
    Draw: new ToolConfig(DRAW_SHAPES)
  };
  selectedTool = 'Scroll';

  private dwvApp: App;
  private metaData: {name: string, value: string}[] = [];
  visibleMetaData: any[] = [] //for pagination usage

  private orientation: string;

  tagsPage = 1;
  tagsPageSize = 10;
  // tagsCollectionSize = this.metadata.length;
  // countries: Country[];

  constructor(private modalService: NgbModal) {}

  ngOnInit() {
    // create app
    this.dwvApp = new App();
    // initialise app
    const viewConfig0 = new ViewConfig(LAYER_GROUP_DIV_ID);
    const options = new AppOptions({'*': [viewConfig0]});
    options.tools = this.tools;
    this.dwvApp.init(options);
    // handle load events
    let nLoadItem = null;
    let nReceivedLoadError = null;
    let nReceivedLoadAbort = null;
    let isFirstRender = null;
    this.dwvApp.addEventListener('loadstart', (/*event*/) => {
      // reset flags
      this.dataLoaded = false;
      nLoadItem = 0;
      nReceivedLoadError = 0;
      nReceivedLoadAbort = 0;
      isFirstRender = true;
      // hide drop box
      //TODO:
      // this.showDropbox(false);
    });
    this.dwvApp.addEventListener('loadprogress', (event: Event) => {
      this.loadProgress = (event as CustomEvent).detail?.loaded;
    });
    this.dwvApp.addEventListener('renderend', (/*event*/) => {
      if (isFirstRender) {
        isFirstRender = false;
        // available tools
        let selectedTool = 'ZoomAndPan';
        if (this.dwvApp.canScroll()) {
          selectedTool = 'Scroll';
        }
        this.onChangeTool(selectedTool);
      }
    });
    this.dwvApp.addEventListener('load', (event: Event) => {
      // set dicom tags
      const dataId = (event as CustomEvent).detail?.dataid
        ?? this.dwvApp.getDataIds()[0];
      this.metaData = metaDataToRows(this.dwvApp.getMetaData(dataId));
      // set data loaded flag
      this.dataLoaded = true;
    });
    this.dwvApp.addEventListener('loadend', (/*event*/) => {
      if (nReceivedLoadError) {
        this.loadProgress = 0;
        alert('Received errors during load. Check log for details.');
        // show drop box if nothing has been loaded
        if (!nLoadItem) {
          //TODO: this.showDropbox(true);
        }
      }
      if (nReceivedLoadAbort) {
        this.loadProgress = 0;
        alert('Load was aborted.');
        //TODO: this.showDropbox(true);
      }
    });
    this.dwvApp.addEventListener('loaditem', (/*event*/) => {
      ++nLoadItem;
    });
    this.dwvApp.addEventListener('error', (event: Event) => {
      console.error((event as CustomEvent).detail?.error ?? event);
      ++nReceivedLoadError;
    });
    this.dwvApp.addEventListener('abort', (/*event*/) => {
      ++nReceivedLoadAbort;
    });

    // handle key events
    this.dwvApp.addEventListener('keydown', (event: Event) => {
      this.dwvApp.defaultOnKeydown((event as CustomEvent).detail);
    });
    // handle window resize
    window.addEventListener('resize', this.dwvApp.onResize);

    // setup drop box
    //TODO: this.setupDropbox();

    // possible load from location
    // this.dwvApp.loadFromUri is deprecated since dwv 0.36.
    if(!this.displayModel) {
      return;
    }
    //Load from Input file
    const files = [new File([
      this.dataBase64toBlob(this.displayModel.data, "application/dicom")
    ], "dicom.dcm", {type: "application/dicom"})]

    this.dwvApp.loadFiles(files);

  }

  /**
   * Handle a change tool event.
   * @param tool The new tool name.
   */
  onChangeTool = (tool: string) => {
    if ( this.dwvApp ) {
      this.selectedTool = tool;
      this.dwvApp.setTool(tool);
      if (tool === 'Draw') {
        this.onChangeShape(DRAW_SHAPES[0]);
      }
    }
  }

  /**
   * Check if a tool can be run.
   *
   * @param tool The tool name.
   * @returns True if the tool can be run.
   */
  canRunTool = (tool: string) => {
    let res: boolean;
    if (tool === 'Scroll') {
      res = this.dwvApp.canScroll();
    } else if (tool === 'WindowLevel') {
      res = this.dwvApp.canWindowLevel();
    } else {
      res = true;
    }
    return res;
  }

  /**
   * Toogle the viewer orientation.
   */
  toggleOrientation = () => {
    if (typeof this.orientation !== 'undefined') {
      if (this.orientation === 'axial') {
        this.orientation = 'coronal';
      } else if (this.orientation === 'coronal') {
        this.orientation = 'sagittal';
      } else if (this.orientation === 'sagittal') {
        this.orientation = 'axial';
      }
    } else {
      // default is most probably axial
      this.orientation = 'coronal';
    }
    // update data view config
    const viewConfig = new ViewConfig(LAYER_GROUP_DIV_ID);
    viewConfig.orientation = this.orientation;
    this.dwvApp.setDataViewConfigs({'*': [viewConfig]});
    // render data
    for (const dataId of this.dwvApp.getDataIds()) {
      this.dwvApp.render(dataId);
    }
  }

  /**
   * Handle a change draw shape event.
   * @param shape The new shape name.
   */
  private onChangeShape = (shape: string) => {
    if ( this.dwvApp && this.selectedTool === 'Draw') {
      this.dwvApp.setToolFeatures({shapeName: shape});
    }
  }

  /**
   * Handle a reset event.
   */
  onReset = () => {
    if ( this.dwvApp ) {
      this.dwvApp.resetDisplay();
    }
  }

  /**
   * Open the DICOM tags dialog.
   */
  openTagsModal(template: TemplateRef<any>) {
    this.refreshTags();
    this.modalService.open(template, { size: 'lg', ariaLabelledBy: 'modal-basic-title' });
  }

  refreshTags() {
    //TODO: if tag.value is a array, content should be json encoded
    this.visibleMetaData = this.metaData.map((tag, i) => ({ id: i + 1, ...tag })).slice(
      (this.tagsPage - 1) * this.tagsPageSize,
      (this.tagsPage - 1) * this.tagsPageSize + this.tagsPageSize,
    );
  }


  //This function is used to convert base64 binary data to a blob
  dataBase64toBlob(base64Data, contentType) {
    // convert base64 to raw binary data held in a string
    // doesn't handle URLEncoded DataURIs - see SO answer #6850276 for code that does this
    const byteString = atob(base64Data);

    // write the bytes of the string to an ArrayBuffer
    const ab = new ArrayBuffer(byteString.length);
    const ia = new Uint8Array(ab);
    for (let i = 0; i < byteString.length; i++) {
      ia[i] = byteString.charCodeAt(i);
    }
    return new Blob([ab], { type: contentType });
  }
}
